const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const vscode = require('vscode');

// 默认用相对路径：按「当前文件所在的工作区根目录」解析，换机器、换盘符都不用改设置。
const DEFAULT_SCRIPT_PATH = '_tool_fmt_md.py';
const DEFAULT_FMT_TRIGGER = '/fmt,、fmt';
const DEFAULT_PUSH_TRIGGER = '/push,、push';
const DEFAULT_AMEND_TRIGGER = '/amend,、amend';
const DEFAULT_PYTHON = 'python';

// 排版一整部长篇小说（148 KB）实测约 0.7 s；60 s 还跑不完只可能是参数写错，让脚本退化成了递归模式。
const RUN_TIMEOUT_MS = 60000;
const GIT_TIMEOUT_MS = 120000;
const CONFIRM_TIMEOUT_MS = 10000;

const CONFIG_SECTION = 'markdownQuick';
const COMMAND_ID = 'markdownQuick.formatFile';

// 一次回车的插入内容：换行，加可选的自动缩进 / 列表符号 / 引用号。用来把「按了回车」和「粘贴了东西」分开，
// 只有前者才允许连同插入内容一起删掉。
const ENTER_INSERT = /^[\r\n]+[ \t]*(?:[-*+][ \t]+|\d+\.[ \t]+|>)?$/;

// ---- 设置 ----

function parseTriggers(raw) {
  const triggers = String(raw || '')
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean);
  // 长词优先，避免同时命中多个触发词时截短了删除范围。
  triggers.sort((a, b) => b.length - a.length);
  return triggers;
}

function getSettings() {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const fmtTriggers = parseTriggers(cfg.get('fmtTrigger', DEFAULT_FMT_TRIGGER));
  const pushTriggers = parseTriggers(cfg.get('pushTrigger', DEFAULT_PUSH_TRIGGER));
  const amendTriggers = parseTriggers(cfg.get('amendTrigger', DEFAULT_AMEND_TRIGGER));
  return {
    enabled: cfg.get('enabled', true),
    fmtTriggers: fmtTriggers.length ? fmtTriggers : parseTriggers(DEFAULT_FMT_TRIGGER),
    pushTriggers: pushTriggers.length ? pushTriggers : parseTriggers(DEFAULT_PUSH_TRIGGER),
    amendTriggers: amendTriggers.length ? amendTriggers : parseTriggers(DEFAULT_AMEND_TRIGGER),
    scriptPath: cfg.get('scriptPath', DEFAULT_SCRIPT_PATH) || DEFAULT_SCRIPT_PATH,
    pythonPath: cfg.get('pythonPath', DEFAULT_PYTHON) || DEFAULT_PYTHON,
  };
}

// ---- 触发词识别 ----

// 在本次改动里找「敲命令再回车」的命中，返回 { kind, message, start, end, expected, commandText }
// （改动后的文档坐标）。
//
// 判据：这次改动是一次回车；在光标所在行的范围内（向前遇到 \n 就停）找最靠右的触发词。
// /fmt 要求触发词紧贴光标；/push 和 /amend 要求触发词后面是空白或光标，空白后面的部分到光标为止就是提交消息。
// 只看光标左侧，不必猜用户敲到第几个字符。删除范围覆盖整次插入（命令 + 回车及其自动缩进），
// 否则残留的换行会和原有空行凑成 \n\n\n，排版工具会把它当成三连空行，插出一段 <br/>。
function findCommandHit(doc, changes, fmtTriggers, pushTriggers, amendTriggers) {
  // 一次回车会插入换行，以及编辑器自动补的缩进或列表符号（在列表里回车得到的是 "\n- "）。
  // 这些都属于「这一次回车」，删的时候要一并撤掉。
  if (!changes.some((c) => ENTER_INSERT.test(c.text))) return null;

  const text = doc.getText();
  // contentChanges 的坐标以改动前为准、按 rangeOffset 降序给出；升序累加长度差换算到改动后。
  const sorted = [...changes].sort((a, b) => a.rangeOffset - b.rangeOffset);
  let shift = 0;
  let hit = null;
  for (const change of sorted) {
    if (ENTER_INSERT.test(change.text)) {
      const start = change.rangeOffset + shift; // 换行在改动后的偏移
      const lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
      const before = text.slice(lineStart, start);

      let best = null;
      const consider = (kind, trigger, idx, message) => {
        if (
          !best ||
          idx > best.idx ||
          (idx === best.idx && trigger.length > best.trigger.length)
        ) {
          best = { kind, trigger, idx, message };
        }
      };

      for (const trigger of fmtTriggers) {
        if (before.endsWith(trigger)) {
          consider('fmt', trigger, before.length - trigger.length, '');
        }
      }

      for (const [kind, triggers] of [
        ['push', pushTriggers],
        ['amend', amendTriggers],
      ]) {
        for (const trigger of triggers) {
          let from = before.length;
          while (from >= 0) {
            const idx = before.lastIndexOf(trigger, from);
            if (idx < 0) break;
            const after = idx + trigger.length;
            // 触发词后面要么直接是光标（没给消息），要么是空白分隔符；/pusher 这种不算命令。
            if (after === before.length || /\s/.test(before[after])) {
              consider(kind, trigger, idx, before.slice(after).trim());
              break;
            }
            from = idx - 1;
          }
        }
      }

      if (best) {
        // 触发词前紧贴着的一串 / 或 、 也算命令的一部分（比如 //////fmt、///、push），一并删掉。
        let deleteFrom = best.idx;
        while (deleteFrom > 0 && (before[deleteFrom - 1] === '/' || before[deleteFrom - 1] === '、')) {
          deleteFrom -= 1;
        }
        const triggerStart = lineStart + deleteFrom;
        hit = {
          kind: best.kind,
          message: best.message,
          start: triggerStart,
          end: start + change.text.length,
          expected: text.slice(triggerStart, start + change.text.length),
          commandText: before.slice(deleteFrom),
        };
      }
    }
    shift += change.text.length - change.rangeLength;
  }
  return hit;
}

// 判断 offset 是否落在 fenced 代码块内。规则按 CommonMark 近似：
// 开栏是行首（可缩进 0-3）连续 3 个以上 ` 或 ~，且反引号开栏的 info string 里不能再出现反引号；
// 闭栏必须同字符、不短于开栏，且后面只剩空白。未闭合的开栏视为一直延续到文末。
function isInsideFence(text, offset) {
  let open = null;
  for (const line of text.slice(0, offset).split('\n')) {
    const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) continue;
    const run = m[1];
    const rest = m[2];
    if (!open) {
      if (run[0] === '`' && rest.includes('`')) continue;
      open = { ch: run[0], len: run.length };
    } else if (run[0] === open.ch && run.length >= open.len && rest.trim() === '') {
      open = null;
    }
  }
  return open !== null;
}

// 第二次回车是否正好落在确认提示末尾。要求提示起点与文本完全一致，防止用户在别处回车误确认。
function findConfirmHit(text, changes, pending) {
  if (!changes.some((c) => ENTER_INSERT.test(c.text))) return null;
  const sorted = [...changes].sort((a, b) => a.rangeOffset - b.rangeOffset);
  let shift = 0;
  let hit = null;
  for (const change of sorted) {
    if (ENTER_INSERT.test(change.text)) {
      const start = change.rangeOffset + shift;
      const promptStart = start - pending.promptText.length;
      if (
        promptStart === pending.promptStart &&
        text.slice(promptStart, start) === pending.promptText
      ) {
        hit = { start, end: start + change.text.length };
      }
    }
    shift += change.text.length - change.rangeLength;
  }
  return hit;
}

// 把改动前的偏移换算到改动后；如果位置落在被替换的区间内部，返回 null。
function mapOffsetThroughChanges(pos, changes) {
  let next = pos;
  const sorted = [...changes].sort((a, b) => a.rangeOffset - b.rangeOffset);
  for (const change of sorted) {
    const end = change.rangeOffset + change.rangeLength;
    if (end <= pos) next += change.text.length - change.rangeLength;
    else if (change.rangeOffset < pos) return null;
    else break;
  }
  return next;
}

function confirmPromptFor(kind, branch) {
  const lang = String(vscode.env.language || 'en').toLowerCase();
  const zh = lang.startsWith('zh');
  if (kind === 'amend') {
    return zh
      ? `当前位于分支 **${branch}**，再按一次回车确认 amend 上次提交`
      : `Currently on branch **${branch}**. Press Enter again to confirm amending the last commit`;
  }
  return zh
    ? `当前位于分支 **${branch}**，再按一次回车确认`
    : `Currently on branch **${branch}**. Press Enter again to confirm`;
}

// 定位脚本：绝对路径直接用；相对路径先按「当前文件所在的工作区根目录」拼，
// 没开工作区（单独打开一个文件）时再从文档所在目录逐级向上找。都找不到返回 null。
function resolveScriptPath(configured, doc) {
  if (path.isAbsolute(configured)) {
    return fs.existsSync(configured) ? configured : null;
  }

  const roots = [];
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
  if (folder) roots.push(folder.uri.fsPath);

  let dir = path.dirname(doc.uri.fsPath);
  for (let i = 0; i < 8; i += 1) {
    roots.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  for (const root of roots) {
    const candidate = path.join(root, configured);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// ---- 扩展主体 ----

function activate(context) {
  const output = vscode.window.createOutputChannel('Markdown 快捷命令');
  // 同一文件不允许并发排版、同一文档不允许并发推送。
  const running = new Set();
  const runningPush = new Set();
  // 自己发起的编辑不参与触发检测（删触发词、回填排版结果都会产生改动事件）。
  let internalEdits = 0;
  // 按文档存待确认的 /push 状态。
  const pendingByDoc = new Map();
  const children = new Set();

  function internalEdit(fn) {
    internalEdits += 1;
    return Promise.resolve()
      .then(fn)
      .finally(() => {
        internalEdits -= 1;
      });
  }

  function showError(message, ...actions) {
    vscode.window.showErrorMessage(`Markdown 快捷命令：${message}`, ...actions).then((choice) => {
      if (choice === '查看输出') output.show(true);
      else if (choice === '打开设置') {
        vscode.commands.executeCommand('workbench.action.openSettings', CONFIG_SECTION);
      }
    });
  }

  // 跑排版脚本，把 stdout/stderr 实时灌进输出面板，返回 { code, stdout, timedOut, spawnError }。
  function runScript(settings, scriptPath, filePath) {
    return new Promise((resolve) => {
      output.appendLine(`──── ${new Date().toLocaleTimeString()}  排版 ${path.basename(filePath)}`);

      let proc;
      try {
        proc = spawn(settings.pythonPath, [scriptPath, filePath], {
          // 脚本按 __file__ 推算仓库根，CWD 其实无关紧要；设成脚本所在目录只为让相对路径的日志更好读。
          cwd: path.dirname(scriptPath),
          windowsHide: true,
          // 管道重定向时 Python 3.14 的 stdout 走 locale 编码（本机 cp936），不强制 UTF-8 中文会变成乱码。
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        });
      } catch (err) {
        output.appendLine(`启动失败：${err.message}`);
        resolve({ code: null, stdout: '', spawnError: err });
        return;
      }

      children.add(proc);
      let stdout = '';
      let timedOut = false;
      let spawnError = null;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, RUN_TIMEOUT_MS);

      const collect = (buf) => {
        const text = buf.toString('utf8');
        stdout += text;
        output.append(text);
      };
      proc.stdout.on('data', collect);
      proc.stderr.on('data', collect);
      proc.on('error', (err) => {
        spawnError = err;
        output.appendLine(`无法启动「${settings.pythonPath}」：${err.message}`);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        children.delete(proc);
        output.appendLine(`──── 退出码 ${code}${timedOut ? '（超时终止）' : ''}`);
        resolve({ code, stdout, timedOut, spawnError });
      });
    });
  }

  // 跑 git，参数走数组不走 shell，提交消息里的引号、$、反引号、中文都不会被转义或展开。
  function runGit(cwd, args, timeoutMs, quiet = false) {
    return new Promise((resolve) => {
      if (!quiet) output.appendLine(`──── $ git ${args.join(' ')}`);

      let proc;
      try {
        proc = spawn('git', args, {
          cwd,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        });
      } catch (err) {
        resolve({ code: null, stdout: '', stderr: '', timedOut: false, error: err });
        return;
      }

      children.add(proc);
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let error = null;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, timeoutMs);

      proc.stdout.on('data', (buf) => {
        const text = buf.toString('utf8');
        stdout += text;
        if (!quiet) output.append(text);
      });
      proc.stderr.on('data', (buf) => {
        const text = buf.toString('utf8');
        stderr += text;
        if (!quiet) output.append(text);
      });
      proc.on('error', (err) => {
        error = err;
        if (!quiet) output.appendLine(`无法启动 git：${err.message}`);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        children.delete(proc);
        if (!quiet) output.appendLine(`──── 退出码 ${code}${timedOut ? '（超时终止）' : ''}`);
        resolve({ code, stdout, stderr, timedOut, error });
      });
    });
  }

  // 把排版结果整体换进编辑器。撤销栈里是一步，Ctrl+Z 能一次撤回。
  async function replaceWholeDocument(editor, next) {
    const doc = editor.document;
    const before = doc.getText();
    if (before === next) return;

    // 排版只改动空白，按字符偏移回位基本对得上；positionAt 会自行夹到文末。
    const cursor = Math.min(doc.offsetAt(editor.selection.active), before.length);
    const full = new vscode.Range(doc.positionAt(0), doc.positionAt(before.length));
    await internalEdit(() => editor.edit((builder) => builder.replace(full, next)));
    const pos = doc.positionAt(Math.min(cursor, doc.getText().length));
    editor.selection = new vscode.Selection(pos, pos);
  }

  async function formatDocument(editor, hit) {
    const doc = editor.document;
    const settings = getSettings();
    const key = doc.uri.toString();

    if (running.has(key)) {
      vscode.window.setStatusBarMessage('Markdown 排版：上一次排版还没结束，已忽略', 3000);
      return;
    }
    if (doc.isUntitled) {
      showError('未命名文件没有磁盘路径，无法排版');
      return;
    }
    const scriptPath = resolveScriptPath(settings.scriptPath, doc);
    if (!scriptPath) {
      showError(`找不到脚本「${settings.scriptPath}」：工作区根目录和当前文件的上级目录里都没有`, '打开设置');
      return;
    }

    running.add(key);
    try {
      // 1. 先删触发词和这次回车，否则它们会被写进文件，多出来的空行还会被脚本当成三连空行。
      if (hit) {
        const range = new vscode.Range(doc.positionAt(hit.start), doc.positionAt(hit.end));
        await internalEdit(() => editor.edit((builder) => builder.delete(range)));
      }

      // 2. 保存。脚本读写的是磁盘，缓冲区里没保存的字它看不见。
      const saved = await doc.save();
      if (!saved) {
        showError('保存失败，未执行排版');
        return;
      }

      // 3. 运行脚本。
      const result = await runScript(settings, scriptPath, doc.uri.fsPath);
      if (result.timedOut) {
        showError(`排版超时（${RUN_TIMEOUT_MS / 1000} 秒），已终止`, '查看输出');
        return;
      }
      if (result.spawnError) {
        showError(`无法启动「${settings.pythonPath}」：${result.spawnError.message}`, '打开设置');
        return;
      }
      if (result.code !== 0) {
        showError(`脚本退出码 ${result.code}，详见输出面板`, '查看输出');
        return;
      }
      if (result.stdout.includes('命中忽略规则')) {
        vscode.window.showWarningMessage('Markdown 快捷命令：该文件命中 .toolignore 规则，脚本跳过了它。');
        return;
      }

      // 4. 把磁盘结果同步回缓冲区。
      // 不能只指望 VS Code 的文件监视器：它可能已经自动 reload（内容自然一致），也可能还没轮到。
      let disk = null;
      try {
        disk = fs.readFileSync(doc.uri.fsPath, 'utf8');
        // VS Code 读文件时会剥掉 BOM，TextDocument 里没有它；这里也剥掉，否则比对永远不等，
        // 一保存就把 BOM 写进正文。
        if (disk.charCodeAt(0) === 0xfeff) disk = disk.slice(1);
      } catch {
        // 读不回来就交给监视器，不是致命错误
      }
      if (disk !== null && !doc.isClosed && disk !== doc.getText()) {
        if (doc.isDirty) {
          // 排版那零点几秒里用户又敲了字：磁盘上已经是被排版过的版本，此时覆盖会吞掉新输入。
          vscode.window.showWarningMessage(
            'Markdown 快捷命令：排版期间文件又被改动过，没有自动覆盖编辑器内容。磁盘上已是排版后的版本，请手动重新加载该文件。'
          );
        } else {
          await replaceWholeDocument(editor, disk);
        }
      }

      const noChange = result.stdout.includes('No changes');
      vscode.window.setStatusBarMessage(
        noChange ? 'Markdown 排版：无改动' : `Markdown 排版：已排版 ${path.basename(doc.uri.fsPath)}`,
        4000
      );
    } catch (err) {
      showError(`${err && err.message ? err.message : err}`, '查看输出');
      output.appendLine(String((err && err.stack) || err));
    } finally {
      running.delete(key);
    }
  }

  // ---- /push 待确认状态 ----

  function clearPending(key) {
    const pending = pendingByDoc.get(key);
    if (!pending) return null;
    clearTimeout(pending.timer);
    pendingByDoc.delete(key);
    return pending;
  }

  // 取消确认时把提示换回原来的命令文本，免得用户敲的东西丢了。
  async function restorePrompt(doc, pending) {
    if (doc.isClosed || pending.promptStart < 0) return;
    try {
      const end = pending.promptStart + pending.promptText.length;
      if (end > doc.getText().length) return;
      const range = new vscode.Range(doc.positionAt(pending.promptStart), doc.positionAt(end));
      if (doc.getText(range) !== pending.promptText) return;
      await internalEdit(() => {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(doc.uri, range, pending.originalCommand);
        return vscode.workspace.applyEdit(edit);
      });
    } catch (err) {
      output.appendLine(`恢复命令文本失败：${err && err.message ? err.message : err}`);
    }
  }

  function cancelPending(doc, reason) {
    const key = doc.uri.toString();
    const pending = clearPending(key);
    if (!pending) return;
    output.appendLine(`已取消待确认的命令（${reason}）`);
    // 推迟一轮，避免和正在应用的这次改动打架。
    setTimeout(() => {
      void restorePrompt(doc, pending);
    }, 0);
  }

  // 命令校验失败时直接把输入的命令换成短报错文字，不用弹通知，也不用用户自己删命令。
  async function failPushCommand(editor, hit, message) {
    const doc = editor.document;
    output.appendLine(`/${hit.kind} 失败：${message}`);
    try {
      if (doc.isClosed) return;
      const range = new vscode.Range(doc.positionAt(hit.start), doc.positionAt(hit.end));
      if (doc.getText(range) !== hit.expected) return;
      const bold = `**${message}**`;
      await internalEdit(async () => {
        const ok = await editor.edit((builder) => builder.replace(range, bold));
        if (ok) {
          const pos = doc.positionAt(hit.start + bold.length);
          editor.selection = new vscode.Selection(pos, pos);
        }
      });
    } catch (err) {
      output.appendLine(`替换命令文本失败：${err && err.message ? err.message : err}`);
    }
  }

  async function beginPush(editor, hit) {
    const doc = editor.document;
    if (doc.isUntitled) {
      await failPushCommand(editor, hit, '未命名文件无法推送');
      return;
    }
    const cwd = path.dirname(doc.uri.fsPath);

    const rootRes = await runGit(cwd, ['rev-parse', '--show-toplevel'], 15000);
    if (rootRes.error) {
      output.appendLine(`无法启动 git：${rootRes.error.message}`);
      await failPushCommand(editor, hit, '无法启动 git');
      return;
    }
    if (rootRes.timedOut) {
      await failPushCommand(editor, hit, 'git 超时');
      return;
    }
    if (rootRes.code !== 0) {
      await failPushCommand(editor, hit, '不在 Git 仓库中');
      return;
    }
    const repoRoot = rootRes.stdout.trim();

    const branchRes = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], 15000);
    if (branchRes.code !== 0) {
      await failPushCommand(editor, hit, '无法读取当前分支');
      return;
    }
    const branch = branchRes.stdout.trim();
    if (!branch || branch === 'HEAD') {
      await failPushCommand(editor, hit, '当前处于分离 HEAD');
      return;
    }

    const statusRes = await runGit(repoRoot, ['status', '--porcelain'], 15000);
    if (statusRes.code !== 0) {
      await failPushCommand(editor, hit, '无法读取工作区状态');
      return;
    }
    const dirty = statusRes.stdout.trim().length > 0;
    const message = (hit.message || '').trim();
    // /amend 没给消息时用 --no-edit 沿用原提交消息，所以不强制要求消息。
    if (!message && dirty && hit.kind === 'push') {
      await failPushCommand(editor, hit, '需要提供提交消息');
      return;
    }

    // git 查询是异步的，回来时文档可能已经变了；确认命令文本还在才动手。
    try {
      if (doc.isClosed) return;
      const expectedRange = new vscode.Range(doc.positionAt(hit.start), doc.positionAt(hit.end));
      if (doc.getText(expectedRange) !== hit.expected) return;
    } catch {
      return;
    }

    const promptText = confirmPromptFor(hit.kind, branch);
    const range = new vscode.Range(doc.positionAt(hit.start), doc.positionAt(hit.end));
    let replaced = false;
    await internalEdit(async () => {
      replaced = await editor.edit((builder) => builder.replace(range, promptText));
      if (replaced) {
        const pos = doc.positionAt(hit.start + promptText.length);
        editor.selection = new vscode.Selection(pos, pos);
      }
    });
    if (!replaced) {
      showError('无法写入确认提示');
      return;
    }

    const key = doc.uri.toString();
    const pending = {
      doc,
      kind: hit.kind,
      promptText,
      promptStart: hit.start,
      originalCommand: hit.commandText,
      message,
      branch,
      repoRoot,
      timer: null,
    };
    pending.timer = setTimeout(() => {
      if (pendingByDoc.get(key) === pending) cancelPending(doc, '超时');
    }, CONFIRM_TIMEOUT_MS);
    pendingByDoc.set(key, pending);
  }

  async function executePush(editor, pending, confirmHit) {
    const doc = editor.document;
    const key = doc.uri.toString();
    if (runningPush.has(key)) {
      vscode.window.setStatusBarMessage('Markdown 快捷命令：上一次推送还没结束，已忽略', 3000);
      return;
    }
    runningPush.add(key);
    try {
      // 1. 先删掉确认提示和第二次回车，它们不能进文件。
      const range = new vscode.Range(doc.positionAt(pending.promptStart), doc.positionAt(confirmHit.end));
      await internalEdit(() => editor.edit((builder) => builder.delete(range)));
      const pos = doc.positionAt(Math.min(pending.promptStart, doc.getText().length));
      editor.selection = new vscode.Selection(pos, pos);

      // 2. 保存所有磁盘上已打开且未保存的文件，避免提交漏掉别的编辑器里的改动。
      const dirtyDocs = vscode.workspace.textDocuments.filter(
        (d) => d.isDirty && !d.isUntitled && d.uri.scheme === 'file'
      );
      for (const d of dirtyDocs) {
        let saved = false;
        try {
          saved = await d.save();
        } catch {
          saved = false;
        }
        if (!saved) {
          showError(`保存失败：${path.basename(d.uri.fsPath)}`);
          return;
        }
      }

      // 3. 再核对一次分支，确认期间可能被切走了。
      const branchRes = await runGit(pending.repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], 15000);
      if (branchRes.code !== 0) {
        showError('无法读取当前分支', '查看输出');
        return;
      }
      const branchNow = branchRes.stdout.trim();
      if (branchNow !== pending.branch) {
        showError(`分支已变为 ${branchNow || '未知'}，已取消`);
        return;
      }

      // 4. 有改动就提交。
      const statusRes = await runGit(pending.repoRoot, ['status', '--porcelain'], 15000);
      if (statusRes.code !== 0) {
        showError('无法读取工作区状态', '查看输出');
        return;
      }
      const dirty = statusRes.stdout.trim().length > 0;
      if (pending.kind === 'push' && dirty && !pending.message.trim()) {
        showError('需要提供提交消息');
        return;
      }
      if (dirty) {
        const addRes = await runGit(pending.repoRoot, ['add', '-A'], 60000);
        if (addRes.error || addRes.timedOut || addRes.code !== 0) {
          showError(addRes.timedOut ? 'git add 超时' : 'git add 失败', '查看输出');
          return;
        }
      }

      let committed = false;
      if (pending.kind === 'amend') {
        // 有改动或有新消息才需要 amend；都没给就跳过提交，只做强制推送（比如上次推送失败后的重试）。
        const message = pending.message.trim();
        if (dirty || message) {
          const commitArgs = message
            ? ['commit', '--amend', '-m', message]
            : ['commit', '--amend', '--no-edit'];
          const commitRes = await runGit(pending.repoRoot, commitArgs, 60000);
          if (commitRes.error || commitRes.timedOut || commitRes.code !== 0) {
            showError(commitRes.timedOut ? 'git commit 超时' : 'git commit 失败', '查看输出');
            return;
          }
          committed = true;
        } else {
          output.appendLine('没有待修改的改动，跳过 amend');
        }
      } else if (dirty) {
        const message = pending.message.trim();
        const commitRes = await runGit(pending.repoRoot, ['commit', '-m', message], 60000);
        if (commitRes.error || commitRes.timedOut || commitRes.code !== 0) {
          showError(commitRes.timedOut ? 'git commit 超时' : 'git commit 失败', '查看输出');
          return;
        }
        committed = true;
      } else {
        output.appendLine('没有待提交的改动，跳过提交');
      }

      // 5. 推送；分支还没有上游时自动建立 origin 上游。
      // /amend 改写了历史，必须 force；--force-with-lease 比 --force 安全，远端有新提交时会拒绝推送。
      // 分支没推过时带 --force-with-lease 也能正常工作（实测），所以统一带上，少一个分支判断。
      const upstreamRes = await runGit(
        pending.repoRoot,
        ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
        15000,
        true
      );
      const forceArgs = pending.kind === 'amend' ? ['--force-with-lease'] : [];
      const pushArgs =
        upstreamRes.code === 0 && upstreamRes.stdout.trim()
          ? ['push', ...forceArgs]
          : ['push', ...forceArgs, '-u', 'origin', pending.branch];
      const pushRes = await runGit(pending.repoRoot, pushArgs, GIT_TIMEOUT_MS);
      if (pushRes.error || pushRes.timedOut || pushRes.code !== 0) {
        showError(pushRes.timedOut ? 'git push 超时' : 'git push 失败', '查看输出');
        return;
      }

      const doneText = committed
        ? pending.kind === 'amend'
          ? '已 amend 并推送'
          : '已提交并推送'
        : '已推送';
      vscode.window.setStatusBarMessage(
        `Markdown 快捷命令：${doneText} ${pending.branch}`,
        5000
      );
    } catch (err) {
      showError(`${err && err.message ? err.message : err}`, '查看输出');
      output.appendLine(String((err && err.stack) || err));
    } finally {
      runningPush.delete(key);
    }
  }

  function onDidChangeTextDocument(event) {
    if (internalEdits > 0) return;
    const settings = getSettings();
    if (!settings.enabled) return;

    const doc = event.document;
    if (doc.languageId !== 'markdown' || doc.uri.scheme !== 'file') return;
    const key = doc.uri.toString();

    // 有待确认的 /push 时，只接受「紧贴确认提示末尾的回车」，其他改动一律取消。
    const pending = pendingByDoc.get(key);
    if (pending) {
      const confirmHit = findConfirmHit(doc.getText(), event.contentChanges, pending);
      if (confirmHit) {
        const editor = vscode.window.visibleTextEditors.find((e) => e.document === doc);
        if (!editor) return;
        clearPending(key);
        setTimeout(() => {
          if (doc.isClosed) return;
          let stillThere = false;
          try {
            const range = new vscode.Range(
              doc.positionAt(pending.promptStart),
              doc.positionAt(confirmHit.start)
            );
            stillThere = doc.getText(range) === pending.promptText;
          } catch {
            // 文档变短后旧区间越界，当作没命中
          }
          if (stillThere) void executePush(editor, pending, confirmHit);
        }, 0);
      } else {
        const mapped = mapOffsetThroughChanges(pending.promptStart, event.contentChanges);
        pending.promptStart = mapped === null ? -1 : mapped;
        cancelPending(doc, '编辑');
      }
      return;
    }

    const hit = findCommandHit(
      doc,
      event.contentChanges,
      settings.fmtTriggers,
      settings.pushTriggers,
      settings.amendTriggers
    );
    if (!hit) return;

    // 代码块里的触发词多半是正文或示例，不当作命令。这一步要取全文，所以只在命中触发词后才做。
    if (isInsideFence(doc.getText(), hit.start)) return;

    const editor = vscode.window.visibleTextEditors.find((e) => e.document === doc);
    if (!editor) return;

    const expected = new vscode.Range(doc.positionAt(hit.start), doc.positionAt(hit.end));
    // 改文档事件里不当场发起编辑，推到下一轮事件循环再动手，免得和正在应用的这次改动打架。
    setTimeout(() => {
      if (doc.isClosed) return;
      // 推迟期间可能又有输入，偏移会失效；确认那段文字仍然原样在才继续。
      let stillThere = false;
      try {
        stillThere = doc.getText(expected) === hit.expected;
      } catch {
        // 文档变短后旧区间越界，当作没命中
      }
      if (!stillThere) return;
      if (hit.kind === 'fmt') void formatDocument(editor, hit);
      else void beginPush(editor, hit);
    }, 0);
  }

  context.subscriptions.push(
    output,
    // activate 的返回值 VS Code 不会当成 Disposable，退出时杀子进程得自己挂进 subscriptions。
    new vscode.Disposable(() => {
      for (const proc of children) {
        proc.kill();
      }
      children.clear();
      for (const pending of pendingByDoc.values()) {
        clearTimeout(pending.timer);
      }
      pendingByDoc.clear();
    }),
    vscode.workspace.onDidChangeTextDocument(onDidChangeTextDocument),
    // 用户手动保存时取消待确认状态，并且别把确认提示写进文件。
    vscode.workspace.onWillSaveTextDocument((event) => {
      const doc = event.document;
      const key = doc.uri.toString();
      const pending = clearPending(key);
      if (!pending || pending.promptStart < 0) return;
      try {
        const range = new vscode.Range(
          doc.positionAt(pending.promptStart),
          doc.positionAt(pending.promptStart + pending.promptText.length)
        );
        if (doc.getText(range) === pending.promptText) {
          event.waitUntil(Promise.resolve([vscode.TextEdit.replace(range, pending.originalCommand)]));
        }
      } catch {
        // 区间失效就不管
      }
    }),
    // 切换到别的编辑器时取消待确认状态，避免确认提示留在后台文档里。
    vscode.window.onDidChangeActiveTextEditor((active) => {
      for (const [key, pending] of [...pendingByDoc]) {
        if (!active || active.document.uri.toString() !== key) {
          cancelPending(pending.doc, '切换编辑器');
        }
      }
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const pending = clearPending(doc.uri.toString());
      if (pending) clearTimeout(pending.timer);
    }),
    vscode.commands.registerCommand(COMMAND_ID, async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      if (editor.document.languageId !== 'markdown') {
        vscode.window.showWarningMessage('Markdown 快捷命令：当前文件不是 Markdown。');
        return;
      }
      await formatDocument(editor, null);
    })
  );
}

exports.activate = activate;
exports.deactivate = () => {};
