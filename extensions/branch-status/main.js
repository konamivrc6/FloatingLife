'use strict';

const vscode = require('vscode');

// —— 状态栏布局 ——
// 一个 StatusBarItem 只有一种 color，没法把「已同步」染灰、分支名染红。
// 要分段上色只能拆成两个相邻的 item；Left 对齐下 priority 越大越靠左，
// 所以同步状态用更大的优先级，保证它永远排在分支名左边。
const SYNC_PRIORITY = 1001;
const BRANCH_PRIORITY = 1000;

// 分支名规则，按数组顺序取第一条命中的，也就是优先级从高到低。
// 关键词大小写不敏感：分支名本身区分大小写，但这里只想表达"这分支是干嘛的"，
// 大写 Main / MAIN 应该和 main 一样处理。
// 颜色默认值全部取自 floatinglife-markdown-highlight 的色表，两边保持同一套视觉语言。
const BRANCH_RULES = [
  { keyword: 'main', configKey: 'colorMain', defaultColor: '#E05561' },   // 红，同 discardTagColor
  { keyword: 'draft', configKey: 'colorDraft', defaultColor: '#BF8FFF' }, // 紫，同 TYPED_TEXT_COLOR
  { keyword: 'ing', configKey: 'colorWip', defaultColor: '#4CAF50' },     // 绿，同 doneTagColor
];
const FALLBACK_COLOR = '#E5C07B';  // 黄，同 timeTagColor
const UNSYNCED_COLOR = '#E05561';  // 红，同 discardTagColor

// 编辑文件时 repository.state.onDidChange 会连着触发（每存一次都可能来两三次），
// 合并成一次渲染，免得状态栏文字抖动。
const RENDER_DEBOUNCE_MS = 80;

// 文案跟随 VS Code 界面语言。env.language 形如 'zh-cn' / 'en'，
// 改语言要重启窗口才生效，所以不需要监听变化。
const TEXT = {
  zh: {
    synced: '已同步',
    unsynced: '未同步',
    noHead: '无分支',
    branchLabel: '分支',
    commitLabel: '提交',
    upstreamLabel: '上游',
    repoLabel: '仓库',
    none: '无',
    detached: '游离 HEAD',
    clickHint: '点击打开源代码管理',
    clickHintBranch: '点击切换分支',
    syncedDetail: '与上游一致，且没有未提交的改动',
    reasonNoUpstream: '没有上游分支',
    reasonDiverged: (ahead, behind) => `领先 ${ahead} / 落后 ${behind} 个提交`,
    reasonDirty: (n) => `${n} 处未提交改动`,
    colon: '：',
    listSep: '；',
    clauseSep: '，',
    blocked: '不能切换分支',
    openScm: '打开源代码管理',
    pickBranch: '选择要切换到的分支',
    currentBranch: '当前分支',
    noBranches: '没有可切换的本地分支',
    checkoutFailed: '切换失败：',
  },
  en: {
    synced: 'Synced',
    unsynced: 'Unsynced',
    noHead: 'No branch',
    branchLabel: 'Branch',
    commitLabel: 'Commit',
    upstreamLabel: 'Upstream',
    repoLabel: 'Repo',
    none: 'none',
    detached: 'detached HEAD',
    clickHint: 'Click to open Source Control',
    clickHintBranch: 'Click to switch branch',
    syncedDetail: 'Matches upstream with no uncommitted changes',
    reasonNoUpstream: 'no upstream branch',
    reasonDiverged: (ahead, behind) => `${ahead} ahead / ${behind} behind`,
    reasonDirty: (n) => (n === 1 ? '1 uncommitted change' : `${n} uncommitted changes`),
    colon: ': ',
    listSep: '; ',
    clauseSep: ', ',
    blocked: 'branch switching is blocked',
    openScm: 'Open Source Control',
    pickBranch: 'Select a branch to switch to',
    currentBranch: 'current',
    noBranches: 'No local branches',
    checkoutFailed: 'Checkout failed: ',
  },
};

function textSet() {
  return vscode.env.language.toLowerCase().startsWith('zh') ? TEXT.zh : TEXT.en;
}

// 同步判定：三件事全满足才算「已同步」——
//   1. 有上游分支（没有 upstream 就谈不上同步，本地建的新分支一律算未同步）
//   2. ahead / behind 都为 0
//   3. 工作区干净（含未跟踪文件，和 git status 说 "working tree clean" 的口径一致）
function syncInfo(state) {
  const head = state.HEAD;
  const ahead = head?.ahead ?? 0;
  const behind = head?.behind ?? 0;
  const changed =
    state.workingTreeChanges.length +
    state.indexChanges.length +
    state.mergeChanges.length;
  const noUpstream = !head?.upstream;
  return {
    synced: !noUpstream && ahead === 0 && behind === 0 && changed === 0,
    noUpstream,
    ahead,
    behind,
    changed,
  };
}

function branchColor(name) {
  const lower = (name || '').toLowerCase();
  const conf = vscode.workspace.getConfiguration('branchStatus');
  for (const rule of BRANCH_RULES) {
    if (lower.includes(rule.keyword)) {
      return conf.get(rule.configKey, rule.defaultColor);
    }
  }
  return conf.get('colorDefault', FALLBACK_COLOR);
}

function errText(err) {
  if (!err) return '';
  return err.message ? err.message : String(err);
}

// 工具提示全部走 appendText，分支名里的 _ * 之类不会被当成 Markdown 语法。
function makeTooltip(lines) {
  const md = new vscode.MarkdownString();
  lines.forEach((line, i) => {
    if (i) md.appendMarkdown('  \n');
    md.appendText(line);
  });
  return md;
}

function branchTooltip(repo, head, t) {
  const lines = [];
  if (head?.name) {
    lines.push(`${t.branchLabel}${t.colon}${head.name}`);
    if (head.commit) lines.push(`${t.commitLabel}${t.colon}${head.commit.slice(0, 7)}`);
    lines.push(`${t.upstreamLabel}${t.colon}${head.upstream?.name || t.none}`);
  } else if (head?.commit) {
    lines.push(t.detached);
    lines.push(`${t.commitLabel}${t.colon}${head.commit.slice(0, 7)}`);
  } else {
    lines.push(t.noHead);
  }
  lines.push(`${t.repoLabel}${t.colon}${repo.rootUri.fsPath}`);
  lines.push(t.clickHintBranch);
  return makeTooltip(lines);
}

// 未同步的原因列表。工具提示和"禁止切换分支"的警告共用一份，
// 免得两处口径讲得不一样。
function syncReasons(info, t) {
  const reasons = [];
  if (info.noUpstream) reasons.push(t.reasonNoUpstream);
  if (info.ahead > 0 || info.behind > 0) {
    reasons.push(t.reasonDiverged(info.ahead, info.behind));
  }
  if (info.changed > 0) reasons.push(t.reasonDirty(info.changed));
  return reasons;
}

function syncTooltip(info, t) {
  if (info.synced) return makeTooltip([`${t.synced}${t.colon}${t.syncedDetail}`]);
  return makeTooltip([`${t.unsynced}${t.colon}${syncReasons(info, t).join(t.listSep)}`]);
}

async function getGitApi() {
  const ext = vscode.extensions.getExtension('vscode.git');
  if (!ext) return null;
  try {
    const exp = ext.isActive ? ext.exports : await ext.activate();
    return exp.getAPI(1);
  } catch {
    return null;
  }
}

// 多仓库工作区（或多根工作区）里优先跟当前编辑器走；
// 没有活动编辑器就退回第一个包含该文件夹的仓库，最后才是列表里的第一个。
function pickRepository(api) {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    try {
      const repo = api.getRepository(editor.document.uri);
      if (repo) return repo;
    } catch {
      // 非文件 URI（untitled 之类）会抛，忽略
    }
  }
  for (const folder of vscode.workspace.workspaceFolders || []) {
    const repo = api.getRepository(folder.uri);
    if (repo) return repo;
  }
  return api.repositories[0] || null;
}

function activate(context) {
  const syncItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    SYNC_PRIORITY
  );
  syncItem.name = '分支同步状态';
  syncItem.command = 'workbench.view.scm';

  const branchItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    BRANCH_PRIORITY
  );
  branchItem.name = '当前分支';
  branchItem.command = 'branchStatus.switchBranch';

  context.subscriptions.push(syncItem, branchItem);

  let api = null;
  let timer = null;
  const watched = new Map(); // repo.rootUri -> Disposable

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      render();
    }, RENDER_DEBOUNCE_MS);
  }

  function hideAll() {
    syncItem.hide();
    branchItem.hide();
  }

  // 每个仓库各订阅一次 state.onDidChange；仓库随打开/关闭增减，所以按 rootUri 去重。
  function watchRepositories() {
    for (const repo of api.repositories) {
      const key = repo.rootUri.toString();
      if (watched.has(key)) continue;
      const disposable = repo.state.onDidChange(schedule);
      watched.set(key, disposable);
      context.subscriptions.push(disposable);
    }
  }

  function render() {
    if (!api) return;

    const repo = pickRepository(api);
    if (!repo) {
      hideAll();
      return;
    }

    const head = repo.state.HEAD;
    const t = textSet();
    const info = syncInfo(repo.state);

    syncItem.text = info.synced ? t.synced : t.unsynced;
    // 「已同步」显式指回 statusBar.foreground，和状态栏里其他文字同色。
    // 不用 undefined：item 可能是从「未同步」变过来的，显式给主题色比指望
    // setter 把 undefined 当作"清除覆盖"更稳。
    syncItem.color = info.synced
      ? new vscode.ThemeColor('statusBar.foreground')
      : vscode.workspace
          .getConfiguration('branchStatus')
          .get('unsyncedColor', UNSYNCED_COLOR);
    syncItem.tooltip = syncTooltip(info, t);
    syncItem.show();

    if (head?.name) {
      branchItem.text = `$(git-branch) ${head.name}`;
      branchItem.color = branchColor(head.name);
    } else if (head?.commit) {
      branchItem.text = `$(git-commit) ${head.commit.slice(0, 7)}`;
      branchItem.color = branchColor('');
    } else {
      branchItem.text = `$(git-branch) ${t.noHead}`;
      branchItem.color = branchColor('');
    }
    branchItem.tooltip = branchTooltip(repo, head, t);
    branchItem.show();
  }

  // 左键分支格：未同步就拦下，同步了才列出本地分支让人切。
  // 这道守卫和状态栏左格共用 syncInfo，口径不会出现"显示已同步却不让切"的错位。
  // 副作用是会被"新分支还没 push -u"卡住——这个命令本身也会被拦住，
  // 那时只能走 SCM 视图里内置 Git 的分支选择器，或者终端里 git checkout。
  async function switchBranch() {
    if (!api) return;

    const repo = pickRepository(api);
    if (!repo) return;

    const t = textSet();
    const info = syncInfo(repo.state);
    if (!info.synced) {
      const action = await vscode.window.showWarningMessage(
        `${t.unsynced}${t.colon}${syncReasons(info, t).join(t.listSep)}${t.clauseSep}${t.blocked}`,
        t.openScm
      );
      if (action) vscode.commands.executeCommand('workbench.view.scm');
      return;
    }

    // detached HEAD 时 current 为 undefined，此时没有"当前分支"可标，照常让人选。
    const current = repo.state.HEAD?.name;

    let branches;
    try {
      branches = await repo.getBranches({ remote: false });
    } catch (err) {
      vscode.window.showErrorMessage(`${t.checkoutFailed}${errText(err)}`);
      return;
    }

    const items = branches
      .filter((b) => b.name)
      .sort((a, b) => {
        if (a.name === current) return -1;
        if (b.name === current) return 1;
        return a.name.localeCompare(b.name);
      })
      .map((b) => ({
        label: b.name,
        description: b.name === current ? t.currentBranch : undefined,
        detail: b.upstream?.name,
        branchName: b.name,
      }));

    if (!items.length) {
      vscode.window.showInformationMessage(t.noBranches);
      return;
    }

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: t.pickBranch,
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked || picked.branchName === current) return;

    try {
      await repo.checkout(picked.branchName);
    } catch (err) {
      vscode.window.showErrorMessage(`${t.checkoutFailed}${errText(err)}`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('branchStatus.switchBranch', switchBranch),
    vscode.window.onDidChangeActiveTextEditor(schedule),
    vscode.workspace.onDidChangeWorkspaceFolders(schedule),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('branchStatus')) render();
    })
  );

  getGitApi().then((gitApi) => {
    if (!gitApi) {
      hideAll(); // 没装或禁用了内置 Git，什么都不显示
      return;
    }
    api = gitApi;
    context.subscriptions.push(
      api.onDidOpenRepository(() => {
        watchRepositories();
        schedule();
      }),
      // 关掉的仓库要把订阅记录一并删掉，否则同一个目录重新打开时
      // watchRepositories 会以为已经订阅过，拿着一个已 dispose 的句柄跳过它。
      api.onDidCloseRepository((repo) => {
        watched.delete(repo.rootUri.toString());
        schedule();
      })
    );
    watchRepositories();
    render();
  });
}

function deactivate() {}

module.exports = { activate, deactivate };
