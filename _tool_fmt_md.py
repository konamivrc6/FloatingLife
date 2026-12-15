"""Markdown 排版标准化：备份 → 标准化 → 写回。正文排版的唯一权威。

全部步骤只作用于 fenced 代码块与行内代码之外：每个行首围栏块（``` / ~~~，含围栏行本身与 info string）和每个配对的 `行内代码` 在管线开始前被整体遮成哨兵字符（围栏用 U+E000，行内代码用 U+E001），跑完逐字还原，所以代码内容逐字节原样保留。

用法：python _tool_fmt_md.py [文件...] [-all]；-all 递归处理当前目录下所有未被 .toolignore 排除的 .md 且跳过确认；不给参数则同样递归，但先询问一次确认。

已知边界：围栏必须位于行首（可缩进）。`> ``` ` 这类嵌在引用块里的围栏匹配不到，其中的内容仍会被排版；未闭合的围栏同样不遮蔽。行内代码按 CommonMark 近似配对：反引号串等长闭合、不跨空行、跳过转义的反引号；找不到闭合的单个反引号按字面保留。
"""

import os
import re
import shutil
import sys
import time

import _lib.toolignore as toolignore


# ── 整行空白判定 ──────────────────────────────────────────────────

# 整行可视为空白的字符：半角空格、全角空格、零宽空格。零宽空格在 step_hygiene 里已被全局删掉，这里仍列入，是为了让 step_whitespace_only_lines 不依赖上游顺序，单独调用也成立。
LINE_BLANK_CHARS = ' \u3000\u200B'


# ── 跨步骤占位符：mask_deferred_placeholders 写入，restore_placeholders 统一还原 ──

SPAN_OPEN = '<span style="text-emphasis: dot; text-emphasis-position: under;">'
SPAN_CLOSE = '</span>'

# 段落对齐标签：四种 align 值的开标签各藏一个占位符，闭合标签共用。新增 align 值只需在 PARAGRAPH_OPEN_TOKENS 里加一行。
# 逐字面量匹配而不是正则：值必须完整写出，避免误伤 `<p align="…">` 以外的 HTML；代价是大小写、引号风格、多余空格都必须与这里完全一致。
PARAGRAPH_OPEN_TOKENS = {
    '<p align="center">': 'PARAGRAPH_START_CENTER_PLACEHOLDER',
    '<p align="right">': 'PARAGRAPH_START_RIGHT_PLACEHOLDER',
    '<p align="left">': 'PARAGRAPH_START_LEFT_PLACEHOLDER',
    '<p align="justify">': 'PARAGRAPH_START_JUSTIFY_PLACEHOLDER',
}
PARAGRAPH_CLOSE = '</p>'

DOT_START_TOKEN = 'DOT_START_PLACEHOLDER'
DOT_END_TOKEN = 'DOT_END_PLACEHOLDER'
PARAGRAPH_END_TOKEN = 'PARAGRAPH_END_PLACEHOLDER'
COMMENT_START_TOKEN = 'COMMENTS_PLACEHOLDER_START'
COMMENT_END_TOKEN = 'COMMENTS_PLACEHOLDER_END'

# token → (还原文本, 是否吃掉紧邻的一个空格)
# eat_space=True：step_cjk_ascii_space 会在占位符与中文之间插一个空格，原文本身也可能带一个，还原时吃掉左右各至多一个。吃空格是输出契约的一部分，不是顺手清理，不可改成不吃。
# eat_space=False 的两个注释占位符原样还原，不可改成 True。
# token 里不可出现连续两个下划线：step_underscore 的 (?<!_)_(?!_) 保护不到 __，会被转义成 \_\_ 而还原失败。DOT 系的单下划线能活过那一步，是因为它先被换成下划线占位符、随后又换回来——改名只要不含 __ 就安全。
PLACEHOLDERS = {
    DOT_START_TOKEN: (SPAN_OPEN, True),
    DOT_END_TOKEN: (SPAN_CLOSE, True),
    **{token: (opener, True) for opener, token in PARAGRAPH_OPEN_TOKENS.items()},
    PARAGRAPH_END_TOKEN: (PARAGRAPH_CLOSE, True),
    COMMENT_START_TOKEN: ('/*', False),
    COMMENT_END_TOKEN: ('*/', False),
}


# ── 步骤内临时占位符：只在一个步骤内生存，用完立即还原，不参与跨步骤还原 ──

BOLD_TOKEN = 'BOLD_PLACEHOLDER'
UNDERSCORE_TOKEN = 'SINGLE-UNDERSCORE-PLACEHOLDER'
LARGE_BLANK_TOKEN = 'LARGE_BLANK_SOMETHING'
TABLE_NL_TOKEN = 'TABLE_NEWLINE_SOMETHING'


# ── 围栏遮蔽 ──────────────────────────────────────────────────────

# BMP 私有区单字符：非 ASCII、非 CJK、非标点，各步骤的正则与 process_paired_markers 的字符扫描都碰不到它。围栏边界上原先只可能落反引号或换行，两者也不在 HW / CJK 类里，所以在此处放哨兵不会凭空造出可排版的位置。
# 用固定哨兵 + 按位置还原，不要用 chr(0xE000 + i)：索引数字是 ASCII 且落在 HW 类里，一旦与中文相邻就会被插空格；索引一大还会走出私有区撞进 CJK 区间。
CODE_SENTINEL = '\uE000'
CODE_SENTINEL_RE = re.compile(re.escape(CODE_SENTINEL))
INLINE_CODE_SENTINEL = '\uE001'
INLINE_CODE_SENTINEL_RE = re.compile(re.escape(INLINE_CODE_SENTINEL))

# 围栏：行首（可缩进）连续 3 个以上 ` 或 ~，可带 info string；闭合围栏须同缩进、以同一串围栏字符起始，反向引用保证 ``` 与 ~~~ 不会互相闭合。
# 匹配范围不含开头行之前的换行、也不含闭合行之后的换行——否则会吃掉围栏与相邻空行之间的换行，让 step_blank_lines 的「拆空行再翻倍」在围栏两侧得出错误结果。
FENCE_RE = re.compile(r'^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[^\n]*$', re.M)


def mask_code_blocks(text):
    """把每个行首 fenced 代码块（含围栏行本身）整体换成哨兵，返回 (掩码文本, 原始块列表)。"""
    blocks = []

    def take(match):
        blocks.append(match.group(0))
        return CODE_SENTINEL

    return FENCE_RE.sub(take, text), blocks


def unmask_code_blocks(masked, blocks):
    """按出现顺序把哨兵还原为原始块；数量不符直接报错，绝不静默吃掉内容。"""
    remaining = iter(blocks)

    def put(_match):
        try:
            return next(remaining)
        except StopIteration:
            raise ValueError('代码块哨兵数量不匹配：某个步骤改动了哨兵本身')

    text = CODE_SENTINEL_RE.sub(put, masked)
    if CODE_SENTINEL in text:
        raise ValueError('代码块哨兵数量不匹配：还原后仍有残留哨兵')
    return text


def _is_escaped(text, index):
    """index 处的字符是否被奇数个反斜杠转义。"""
    count = 0
    i = index - 1
    while i >= 0 and text[i] == '\\':
        count += 1
        i -= 1
    return count % 2 == 1


def _find_inline_code_close(text, start, run_len):
    """从 start 起找与开栏等长的反引号串；跨过 CODE_SENTINEL（围栏块）或空行则视为未闭合。"""
    n = len(text)
    j = start
    while j < n:
        ch = text[j]
        if ch == CODE_SENTINEL:
            return None
        if ch == '\n':
            # CommonMark 代码段不能跨段落：下一行若是空行（或文末）就没有闭合。
            k = j + 1
            while k < n and text[k] in ' \t':
                k += 1
            if k >= n or text[k] == '\n':
                return None
            j += 1
            continue
        if ch == '`':
            k = j
            while k < n and text[k] == '`':
                k += 1
            if k - j == run_len:
                return k
            j = k
            continue
        j += 1
    return None


def mask_inline_code(text):
    """把配对的 `行内代码`（含两侧反引号）整体换成行内哨兵，返回 (掩码文本, 原始片段列表)。"""
    spans = []
    out = []
    n = len(text)
    i = 0
    while i < n:
        if text[i] == '`' and not _is_escaped(text, i):
            j = i
            while j < n and text[j] == '`':
                j += 1
            run_len = j - i
            close_end = _find_inline_code_close(text, j, run_len)
            if close_end is not None:
                spans.append(text[i:close_end])
                out.append(INLINE_CODE_SENTINEL)
                i = close_end
                continue
            out.append(text[i:j])
            i = j
        else:
            out.append(text[i])
            i += 1
    return ''.join(out), spans


def unmask_inline_code(masked, spans):
    """按出现顺序还原行内代码；数量不符直接报错。"""
    remaining = iter(spans)

    def put(_match):
        try:
            return next(remaining)
        except StopIteration:
            raise ValueError('行内代码哨兵数量不匹配：某个步骤改动了哨兵本身')

    text = INLINE_CODE_SENTINEL_RE.sub(put, masked)
    if INLINE_CODE_SENTINEL in text:
        raise ValueError('行内代码哨兵数量不匹配：还原后仍有残留哨兵')
    return text


def assert_placeholders_absent(text, filepath):
    """源文件里若已出现占位符或哨兵文本，直接报错退出：宁可停下，也不要静默改坏内容。

    一并覆盖哨兵：源文件若已含 U+E000 / U+E001，若无围栏或行内代码，unmask 会 StopIteration；有匹配块时则会静默还原成错误的位置。前置检查把这两种情况变成一条清晰报错。
    """
    candidates = list(PLACEHOLDERS) + [BOLD_TOKEN, UNDERSCORE_TOKEN, LARGE_BLANK_TOKEN, TABLE_NL_TOKEN, CODE_SENTINEL, INLINE_CODE_SENTINEL]
    offenders = [token for token in candidates if token in text]
    if offenders:
        raise SystemExit(f"[{filepath}] 源文件已包含占位符文本 {offenders}，请先改名后重跑；本次未做任何修改。")


# ── 数字与单位 ────────────────────────────────────────────────────

# 裸角度符号「°」与百分号「%」不在此列：按排版惯例它们紧贴数字（30°、0.1°、50%），插空格是错的。°C / °F / ℃ 是完整单位，仍走「数字 + 空格 + 单位」的规则。
UNIT_WHITELIST = "mal J mol m m/s J/mal g g/m³ ℃ K °F °C s min h d cal eV Wh lb oz t u Da L gal N Pa bar atm torr psi mmHg A V W Ω Hz F H T S dB pH B bit byte Å ft in mi nmi rad deg M kat mol/L lm lx Bq Gy Sv C".split()
SI_PREFIX = r'(Y|Z|E|P|T|G|M|k|h|da|d|c|m|μ|n|p|f|a|z|y)?'


def _build_number_unit_re():
    """单位按长度降序排成交替串，避免短单位先匹配、把长单位截断。"""
    alternatives = '|'.join(re.escape(unit) for unit in sorted(UNIT_WHITELIST, key=len, reverse=True))
    return re.compile(rf'(\d+(?:\.\d+)?){SI_PREFIX}({alternatives})(?!\w)')


NUMBER_UNIT_RE = _build_number_unit_re()


# ── 中英之间的间距字符类 ──────────────────────────────────────────

CJK = '[\u4e00-\u9fff\u3400-\u4dbf\uF900-\uFAFF]'
# 「.」故意不列入 HW：文件名扩展名、小数与英文缩写里的句点不该被两侧补空格，不管相邻的是中文还是 ASCII。
HW = r'[a-zA-Z0-9!@$%^&()\-=+{};:\'",\/?]'


# ── 成对标记扫描 ──────────────────────────────────────────────────


def process_paired_markers(text, marker, open_replacement, close_replacement, skip_when_ascii_adjacent=False, no_cross_newline=False):
    """处理成对标记，奇数次出现替换为 open_replacement，偶数次替换为 close_replacement。
    当 skip_when_ascii_adjacent=True 时，若标记前或后有 ASCII 字母/数字相邻，则不替换该标记，避免误改英文内容。
    当 no_cross_newline=True 时，若当前标记与下一个匹配标记之间包含换行符，则不替换该标记，避免跨行配对。"""
    result = []
    is_open = True
    i = 0
    marker_len = len(marker)
    while i < len(text):
        if text[i:i+marker_len] == marker:
            if skip_when_ascii_adjacent:
                prev_char = text[i-1] if i > 0 else ''
                next_char = text[i+marker_len] if i + marker_len < len(text) else ''
                if (prev_char and prev_char.isascii() and prev_char.isalnum()) or \
                   (next_char and next_char.isascii() and next_char.isalnum()):
                    result.append(marker)
                    i += marker_len
                    continue
            if no_cross_newline and is_open:
                next_pos = text.find(marker, i + marker_len)
                if next_pos == -1:
                    result.append(text[i:])
                    break
                if '\n' in text[i + marker_len:next_pos]:
                    result.append(text[i:next_pos + marker_len])
                    i = next_pos + marker_len
                    continue
            result.append(open_replacement if is_open else close_replacement)
            is_open = not is_open
            i += marker_len
        else:
            result.append(text[i])
            i += 1
    return ''.join(result)


# ── 各步骤 ────────────────────────────────────────────────────────


def step_hygiene(text):
    """删除 <br/> 与零宽空格。跑在掩码之后，所以围栏里的它们会被保留。"""
    return re.sub('<br/>|\u200B', '', text)


def mask_deferred_placeholders(text):
    """把 DOT span 与四种对齐值的段落标签藏成占位符，交给 restore_placeholders 统一还原。"""
    text = text.replace(SPAN_OPEN, DOT_START_TOKEN)
    text = text.replace(SPAN_CLOSE, DOT_END_TOKEN)
    for opener, token in PARAGRAPH_OPEN_TOKENS.items():
        text = text.replace(opener, token)
    return text.replace(PARAGRAPH_CLOSE, PARAGRAPH_END_TOKEN)


def _replace_dashes_callback(match):
    """替换4个及以上连续-为——，但跳过表格分隔线。
    若该段-的前一个字符和后一个字符都属于 : 或 |，则不替换。"""
    start = match.start()
    end = match.end()
    text = match.string

    prev_char = text[start - 1] if start > 0 else ''
    next_char = text[end] if end < len(text) else ''

    if prev_char in ':|' and next_char in ':|':
        return match.group(0)
    return '——'


def step_punctuation(text):
    """连续6个半角句号 → 全角省略号，连续4个及以上连字符 → 全角破折号（跳过表格分隔线）。"""
    text = re.sub(re.escape('......'), '……', text)
    return re.sub(r'-{4,}', _replace_dashes_callback, text)


def step_quotes(text):
    """半角引号 → 全角引号（相邻有 ASCII 字母/数字时不替换，保留为英文引号）。"""
    text = process_paired_markers(text, '"', '“', '”', skip_when_ascii_adjacent=True)
    return process_paired_markers(text, "'", '‘', '’', skip_when_ascii_adjacent=True)


def step_cjk_ascii_space(text):
    """在中文字符与英文/半角字符之间插入空格。"""
    text = re.sub(f'({CJK})({HW})', r'\1 \2', text)
    return re.sub(f'({HW})({CJK})', r'\1 \2', text)


def step_number_unit_space(text):
    """在数字和单位之间插入空格。"""
    return NUMBER_UNIT_RE.sub(r'\1 \2\3', text)


def step_emphasis(text):
    """处理斜体和加粗标记，在标记内部紧贴标记处插入零宽空格。"""
    text = text.replace('/*', COMMENT_START_TOKEN)
    text = text.replace('*/', COMMENT_END_TOKEN)
    text = text.replace('**', BOLD_TOKEN)
    text = process_paired_markers(text, '*', '*\u200B', '\u200B*', no_cross_newline=True)
    return process_paired_markers(text, BOLD_TOKEN, '**\u200B', '\u200B**', no_cross_newline=True)


def step_underscore(text):
    """对下划线转义：先还原已有的转义，再转义单体下划线。"""
    text = text.replace('\\_', '_')
    text = re.sub(r'(?<!_)_(?!_)', UNDERSCORE_TOKEN, text)
    text = text.replace('_', '\\_')
    return text.replace(UNDERSCORE_TOKEN, '_')


def step_whitespace_only_lines(text):
    """整行只含空白字符时清空该行；行首是 `>` 且整行只由 `>` 与空白组成时，删掉全部空白只留下 `>`（`> >` → `>>`）。

    只处理「整行」：行内出现 `>` 以外的实际文字（如 `> 引用正文`）一律不动。放在 step_blank_lines 之前，清空后的行才能正常参与空行压缩与引用行合并。"""
    text = re.sub(rf'^[{LINE_BLANK_CHARS}]+$', '', text, flags=re.M)

    def strip_blanks(match):
        return re.sub(rf'[{LINE_BLANK_CHARS}]', '', match.group(0))

    return re.sub(rf'^(?=>)[{LINE_BLANK_CHARS}>]+$', strip_blanks, text, flags=re.M)


def step_blank_lines(text):
    """空行标准化：删行尾空格、压缩连续空行、把三连空行展开成 <br/> 段、保护表格行、合并引用行。

    内部顺序是承重的，不可重排：LARGE_BLANK 的展开必须留在原位，因为它引入真换行与 <br/> 行，紧随的引用行合并依赖这个位置。
    """
    text = re.sub(r' +\n', '\n', text)
    text = re.sub(r'\n +', '\n', text)
    while re.search(r'\n\n\n\n', text):
        text = re.sub(r'\n\n\n\n', '\n\n\n', text)
    text = text.replace('\n\n\n', LARGE_BLANK_TOKEN)

    text = re.sub(r'\n\n', '\n', text)
    text = re.sub(r'\|\n\|', TABLE_NL_TOKEN, text)
    text = re.sub(r'\n', '\n\n', text)
    text = text.replace(TABLE_NL_TOKEN, '|\n|')

    text = text.replace(LARGE_BLANK_TOKEN, '\n\n<br/>\n<br/>\n<br/>\n\n')
    # 引用标记必须锚在行首：不锚定的话，`<br/>` 结尾的 `>` 会被当成引用行，还会把下一个 `>` 当作 group 2 消费掉。re.sub 从消费位置之后继续扫描，真正的引用行因此无法参与下一轮匹配，每行错开一格，整段引用被空行切开。
    text = re.sub(r'(?m)^([ \t]*>[^\n]*)\n\n(?=[ \t]*>)', r'\1\n', text)
    return text


def restore_placeholders(text):
    """统一还原跨步骤占位符；空格敏感的条目吃掉紧邻的一个空格。"""
    for token, (original, eat_space) in PLACEHOLDERS.items():
        pattern = (' ?' + re.escape(token) + ' ?') if eat_space else re.escape(token)
        text = re.sub(pattern, lambda _match: original, text)
    return text


# ── 管线 ──────────────────────────────────────────────────────────


def format_markdown(text):
    """排版规范化主流程：fenced 代码块和行内代码整体绕过全部步骤，最后逐字还原。"""
    # 行尾统一 LF。\r 算文件卫生而非排版，所以放在掩码之前、全局生效；否则围栏内的 \r 会被原样还原，CRLF 输入变成「栏外 LF、栏内 CRLF」的混合行尾。
    text = text.replace('\r', '')
    text, blocks = mask_code_blocks(text)
    text, inline_spans = mask_inline_code(text)
    text = step_hygiene(text)
    text = mask_deferred_placeholders(text)
    text = step_punctuation(text)
    text = step_quotes(text)
    text = step_cjk_ascii_space(text)
    text = step_number_unit_space(text)
    text = step_emphasis(text)
    text = step_underscore(text)
    text = step_whitespace_only_lines(text)
    text = step_blank_lines(text)
    text = restore_placeholders(text)
    text = unmask_inline_code(text, inline_spans)
    return unmask_code_blocks(text, blocks)


def process_file(filepath):
    """处理单个 Markdown 文件：标准化 → 有变化才备份并写回。"""
    if not os.path.isfile(filepath):
        print(f"Error: file '{filepath}' not found. Skipping.")
        return

    with open(filepath, 'r', encoding='utf-8', newline='') as f:
        content = f.read()

    # 放在备份之前：命中时不留下 _Original 残骸
    assert_placeholders_absent(content, filepath)

    formatted = format_markdown(content)

    # 逐字节比对：无变化则不建备份、不写回，免得堆出一批与原文相同的 _Original。
    # \r 归一已在 format_markdown 开头做过，所以 CRLF 文件走的是「有变化」分支，不会漏掉。
    if formatted == content:
        print(f"[{filepath}] No changes, skipping.")
        return

    base, ext = os.path.splitext(filepath)
    backup_path = base + "_Original" + ext

    shutil.copy2(filepath, backup_path)
    print(f"[{filepath}] Backup saved as: {backup_path}")

    with open(filepath, 'w', encoding='utf-8', newline='') as f:
        f.write(formatted)

    print(f"[{filepath}] Modification complete.")


def collect_targets(args):
    """收集待处理文件：给了参数就用参数（逐个查忽略规则并打印），否则递归当前目录下的 .md。"""
    if args:
        targets = []
        for filepath in args:
            if toolignore.is_ignored(os.path.basename(filepath)):
                print(f"[{filepath}] 命中忽略规则，跳过。")
                continue
            targets.append(filepath)
        return targets

    md_files = []
    for root, dirs, files in os.walk('.'):
        for f in files:
            if f.endswith('.md') and not toolignore.is_ignored(f):
                md_files.append(os.path.join(root, f))
    return md_files


def main():
    args = sys.argv[1:]
    # -all：递归全部并跳过确认，供脚本调用；同传的位置参数被忽略，「全部」已涵盖它们
    all_flag = '-all' in args
    if all_flag:
        args = []

    if not all_flag and not args:
        print("未指定文件，将遍历当前目录及所有子目录，标准化所有 .md 文件。")
        answer = input("是否继续？(Y/n): ").strip().lower()
        if answer and answer not in ('y', 'yes'):
            print("已取消。")
            sys.exit(0)

    targets = collect_targets(args)

    # 「未找到」只在递归模式下打印
    if not args and not targets:
        print("未找到 .md 文件。")
        sys.exit(0)

    if not args:
        print(f"找到 {len(targets)} 个 .md 文件，开始处理...")
    for filepath in targets:
        process_file(filepath)

    print("All files processed.")
    time.sleep(0.5)
    sys.exit(0)


if __name__ == "__main__":
    main()
