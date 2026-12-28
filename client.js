// Browser half of dsh-user-memory: the sidebar entry and the 多级记忆 panel.
// Also the two session chips beside the composer (工作流 / 短期目标), which is why
// this half also registers into `conversation.input.left`.
window.__ModuleLoader__.load({
  id: 'dsh-user-memory',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    // The harness' own menu primitive, so the chip looks and behaves like the
    // agent-preset seat instead of hand-rolling a popover. Missing (older shell,
    // or a profile that did not inject it) is survivable: ModeChip then renders a
    // plain <select>, which still switches modes.
    let Menu = null;
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      Menu = typeof primitives?.Menu === 'function' ? primitives.Menu : null;
    } catch (error) {
      Menu = null;
    }

    // 记忆海是全屏浮层。挂到 body 上，而不是挂在面板的根里：面板外面那几层
    // 宿主容器可能带 transform/filter/contain，position:fixed 会被它们收编成
    // 那个盒子的子元素，z-index 再大也盖不住宿主自己的标题栏（左上角叠字）。
    // 拿不到 react-dom 就退回原位渲染——难看一点，但不会整个面板崩掉。
    let ReactDOM = null;
    try {
      ReactDOM = require('react-dom');
    } catch (error) {
      ReactDOM = null;
    }
    const renderOverlay = function (children) {
      if (
        ReactDOM &&
        typeof ReactDOM.createPortal === 'function' &&
        typeof document !== 'undefined' &&
        document.body
      ) {
        return ReactDOM.createPortal(children, document.body);
      }
      return children;
    };

    const ROUTE = '/api/dsh-user-memory';
    const PANEL_ID = 'user-memory';
    const PANEL_ORDER = 40;
    // A pseudo-tab: no file behind it, it shows the suggestion waiting area.
    const PENDING_KEY = '__pending__';
    const SKILL_KEY = '__skills__';
    // Right-sidebar tab that hosts the same Skill 目录 next to the conversation
    // (session-scoped, so the sessionId comes from the slot props).
    const SIDEBAR_SKILL_ID = 'user-memory-skills';
    // The other pseudo-tab: the temporary working set. Same shape as the other
    // keys on purpose — the panel's dirty/active logic keys off `file`.
    const TEMP_KEY = '__temp__';
    // The two lists the session chips pick from, one pseudo-tab each (0.9.1).
    // They still share modes.json: a workflow says how the AI should work, a goal
    // says what this conversation is for, and a long workflow list used to push
    // every goal several screens down the same page.
    const WORKFLOW_KEY = '__workflow__';
    const GOAL_KEY = '__goal__';
    // Pre-0.9.1 the two lists shared this one tab. It stays declared only so an
    // old profile still carrying it (remembered tab, hidden list) lands right.
    const MODES_KEY = '__modes__';
    // Where the panel opens, and where it comes back to. 临时记忆 is the tab the
    // user acts on most of the time; landing on 必须遵守 is just the first file in
    // the list, not a decision. The last tab the user chose is remembered so a
    // reopened panel does not silently jump back to the first file.
    const DEFAULT_TAB = TEMP_KEY;
    const ACTIVE_TAB_KEY = 'dsh-user-memory:active-tab';
    // 面板显隐设置（0.8.2）。只影响面板看不看得到，绝不影响注入——隐藏一个
    // 标签页不等于把它从上下文里拿掉，这条边界写在设置页上，也写进 README。
    const SETTINGS_KEY = '__settings__';
    const UI_KEY = 'dsh-user-memory:ui';
    const PRESETS = [
      { id: 'all', title: '全部', hidden: [] },
      { id: 'simple', title: '简洁', hidden: ['log.md', WORKFLOW_KEY, GOAL_KEY, TEMP_KEY] },
      { id: 'work', title: '工作', hidden: ['log.md'] },
      { id: 'game', title: '游戏', hidden: ['log.md', 'rules-must.md', 'agent.md', 'rules-should.md'] },
    ];
    // 0.9.1 把「工作流 / 目标」一页拆成两页。旧档案里记的可能是合页的 key，
    // 读进来时展开成两个新 key：藏起来的仍然是藏起来的，不会因为拆页突然冒出来。
    const expandLegacyTab = (list) => {
      const next = [];
      for (const value of list) {
        if (value === MODES_KEY) next.push(WORKFLOW_KEY, GOAL_KEY);
        else next.push(value);
      }
      return next;
    };
    const readUi = () => {
      try {
        const raw = window.localStorage.getItem(UI_KEY);
        const parsed = raw === null ? null : JSON.parse(raw);
        if (parsed && Array.isArray(parsed.hidden)) {
          return {
            hidden: expandLegacyTab(parsed.hidden.filter((value) => typeof value === 'string')),
            preset: typeof parsed.preset === 'string' ? parsed.preset : 'custom',
            // Red dot on the sidebar icon. On by default: a waiting suggestion is
            // exactly the kind of thing that stays invisible unless something
            // points at it. Purely a panel hint — it never touches the injected
            // text, so the prompt stays byte-identical.
            dot: parsed.dot !== false,
            // 记忆海里按分类隐藏（「工作流」「目标」）。它和标签页显隐是两回事：
            // 藏起来的只是那片星，条目本身还在，编辑页照旧。
            seaHidden: Array.isArray(parsed.seaHidden)
              ? parsed.seaHidden.filter((value) => typeof value === 'string')
              : [],
            // 会话输入框旁的两个 chip 也可以收起来（'workflow' / 'goal'）。
            chips: Array.isArray(parsed.chips)
              ? parsed.chips.filter((value) => value === 'workflow' || value === 'goal' || value === 'device')
              : [],
          };
        }
      } catch (error) {
        /* no storage: every tab stays visible */
      }
      return { hidden: [], preset: 'all', dot: true, seaHidden: [], chips: [] };
    };
    const writeUi = (ui) => {
      try {
        window.localStorage.setItem(UI_KEY, JSON.stringify(ui));
      } catch (error) {
        /* no storage: the setting lasts for this session only */
      }
      // The sidebar icon is mounted outside the panel and cannot read the panel's
      // state; a window event is the cheapest way to make it re-read the switch
      // the moment it flips.
      try {
        window.dispatchEvent(new Event('umem-ui-changed'));
      } catch (error) {
        /* not a browser context: nothing to notify */
      }
    };

    // 条目模型的客户端一半：服务端 parseDoc 产出的结构，面板只做局部改写，保存时
    // 整份 doc 发回去由 composeDoc 重新串成 markdown（逐字节可逆，手改的记录文件
    // 不会因为面板保存而被整体重排）。全局 entryIndex 的口径与服务端 flattenDoc
    // 一致：先 preamble 的段落，再按组顺序的条目。
    const emptyDoc = () => ({ title: '', comments: [], preamble: [], groups: [] });
    const cloneDoc = (doc) => JSON.parse(JSON.stringify(doc || emptyDoc()));
    const docSignature = (doc) => (doc ? JSON.stringify(doc) : '');
    const entryLists = (doc) => [doc.preamble || []].concat((doc.groups || []).map((group) => group.entries || []));
    function entryAt(doc, index) {
      let rest = index;
      for (const list of entryLists(doc)) {
        if (rest < list.length) return { list: list, at: rest };
        rest -= list.length;
      }
      return null;
    }
    const entryCount = (doc) => entryLists(doc).reduce((sum, list) => sum + list.length, 0);
    // 设置页永远可见：它是把别的页重新放出来的唯一入口。
    const isKnownVisible = (tab, hidden) => tab === SETTINGS_KEY || hidden.indexOf(tab) < 0;

    // The two chip slots' registry ids and orders. Workflow sits left of the goal
    // because it is the one with a default and the one picked in most sessions.
    const WORKFLOW_CHIP_ID = 'user-memory-workflow';
    const GOAL_CHIP_ID = 'user-memory-goal';
    const STEP_CHIP_ID = 'user-memory-step';
    const WORKFLOW_CHIP_ORDER = 20;
    const GOAL_CHIP_ORDER = 21;
    const STEP_CHIP_ORDER = 22;
    // 菜单最后一项：收起这个 chip。收起来以后靠面板设置再打开。
    const HIDE_CHIP = '__hide_chip__';
    // The server's sentinel for "deliberately no workflow", as opposed to "" =
    // follow the deployment default. A goal uses "" and this value alike: no goal.
    const NONE_PICK = '__none__';
    // "Let the model pick": the server injects a menu of names + first lines, and
    // the model reads one with `workflow_read` only when the task really matches.
    const AUTO_PICK = '__auto__';

    // Chinese-first labels: the user should never have to read a filename.
    const FILES = [
      { file: 'rules-must.md', title: '必须遵守', hint: '高优先级的行为要求' },
      { file: 'agent.md', title: '行为设定', hint: 'AI 面对用户时的做事方式' },
      { file: 'profile.md', title: '用户画像', hint: '关于用户的背景，用来调整 AI 的表达' },
      { file: 'rules-should.md', title: '可选遵守', hint: '酌情执行，优先级低于上面' },
      {
        file: 'host-env.md',
        title: '本机环境',
        hint: '这台机器已经配置了什么：事实一句注入，详情不进上下文，AI 需要时按 id 自己读',
      },
      { file: 'log.md', title: '变更日志', hint: '只给用户自己记账，不注入' },
    ];

    // Tabs = the editable files, plus the pseudo-tabs: the temporary working set,
    // the two lists the session chips pick from, the waiting area where I propose
    // and only the user's click decides, and the view settings.
    const TABS = FILES.concat([
      {
        file: TEMP_KEY,
        title: '临时记忆',
        hint: '跨会话交接、等待项；会话内目标请用「短期目标」。只在用户要求时写入；标成完成后立刻从注入里消失（数据留在归档里，可恢复）',
      },
      { file: WORKFLOW_KEY, title: '工作流', hint: '多套「AI 该怎么干活」的做法，可设一个默认；会话里用输入框上方的小按钮选' },
      { file: GOAL_KEY, title: '短期目标', hint: '这个会话要完成什么；没有默认，不选就完全不注入' },
      { file: PENDING_KEY, title: '待确认', hint: '查看 AI 提议、人工决定和自动写入记录' },
      {file: SKILL_KEY, title:'Skill 目录', hint:'按需推荐 · 仅下一轮有效'},
      { file: SETTINGS_KEY, title: '设置', hint: '记忆审批、默认设备、注入层级与界面显示' },
    ]);

    // localStorage may be missing or throw (private mode, embedded webview), and
    // a panel that cannot remember a tab is a nuisance, not an error: every
    // access degrades to the default instead of breaking the render.
    const isKnownTab = (value) => TABS.some((entry) => entry.file === value);
    // 旧版本把工作流和短期目标记成同一个 `__modes__`。那个 key 现在不是一个
    // 分页了，但记住的「上次停在哪」不该因此被丢掉：落到工作流那页，用户一看
    // 就知道旁边多出了短期目标一页。
    const legacyTab = (value) => (value === MODES_KEY ? WORKFLOW_KEY : value);
    const readActiveTab = () => {
      try {
        const saved = window.localStorage.getItem(ACTIVE_TAB_KEY);
        if (typeof saved === 'string') {
          const mapped = legacyTab(saved);
          if (isKnownTab(mapped)) return mapped;
        }
      } catch (error) {
        /* no storage: fall through to the default */
      }
      return DEFAULT_TAB;
    };
    const writeActiveTab = (file) => {
      if (!isKnownTab(file)) return;
      try {
        window.localStorage.setItem(ACTIVE_TAB_KEY, file);
      } catch (error) {
        /* no storage: the panel still switches, it just forgets next time */
      }
    };

    // 线性图标只辅助辨识，按钮仍用原来的文字和事件。
    const tabPaths = [
      'M12 3 4 6v6q1 6 8 9 7-3 8-9V6Z M8 12l3 3 5-6',
      'M4 7h4m4 0h8M4 17h9m4 0h3 M12 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
      'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 20q1-6 8-6t8 6',
      'M5 5h14v16l-7-5-7 5Z',
      'M3 4h18v13H3Z M12 17v3m-5 0h10',
      'M5 7a9 9 0 1 1-1 8M4 3v5h5m3 0v5l3 2',
      'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l4 2',
      'M3 4h7v6H3ZM14 14h7v6h-7ZM10 7h7v7',
      'M20 12a8 8 0 1 1-8-8M16 12a4 4 0 1 1-4-4m0 4 9-9m-5 0v5h5',
      'M4 4h16v16H4ZM8 12l3 3 5-6',
      'M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4Zm10 3h6m-3-3v6',
      'M19 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0M12 3v2m0 14v2M3 12h2m14 0h2M6 6l1 1m10 10 1 1M6 18l1-1M17 7l1-1',
    ];
    function lineIcon(path, size = 17) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true }, h('path', { d: path }));
    }

    const CSS = [
      '.umem-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);}',
      '.umem-head{padding:18px 24px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);}',
      '.umem-title{font-size:16px;font-weight:600;margin:0 0 4px;}',
      '.umem-sub{font-size:12px;color:var(--dsw-alias-label-tertiary);word-break:break-all;}',
      '.umem-tabs{display:flex;gap:6px;flex-wrap:wrap;padding:12px 24px 0;}',
      '.umem-tab{border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;padding:6px 12px;border-radius:8px;cursor:pointer;font-family:inherit;}',
      '.umem-tab:hover{background:var(--dsw-alias-interactive-hover);}',
      '.umem-tab[data-on="1"]{font-weight:600;background:var(--dsw-alias-interactive-selected);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1);}',
      '.umem-dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);margin-left:6px;vertical-align:middle;}',
      '.umem-cut{display:inline-flex;align-items:center;justify-content:center;min-width:14px;height:14px;border-radius:7px;background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-bg-base);font-size:10px;font-weight:700;margin-left:4px;line-height:1;}',
      '.umem-iconwrap{position:relative;display:inline-flex;align-items:center;justify-content:center;}',
      '.umem-badge{position:absolute;top:-2px;right:-3px;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-primary,#fff);box-shadow:0 0 0 1.5px var(--dsw-alias-bg-base);pointer-events:none;}',
      '.umem-hintbar{line-height:1.6;padding:8px 24px 0;font-size:12px;color:var(--dsw-alias-label-tertiary);}',
      '.umem-body{flex:1;min-height:0;padding:10px 24px;display:flex;}',
      '.umem-editor{flex:1;min-height:0;width:100%;box-sizing:border-box;resize:none;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:12px 14px;font-family:ui-monospace,Consolas,"Courier New",monospace;font-size:13px;line-height:1.65;}',
      '.umem-editor:focus{outline:none;border-color:var(--dsw-alias-brand-primary);}',
      '.umem-entries{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;padding-bottom:8px;}',
      '.umem-group{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:8px;background:var(--dsw-alias-bg-layer-1);}',
      '.umem-grouphead{display:flex;gap:8px;align-items:center;}',
      '.umem-gtitle{flex:1;min-width:0;font-weight:600;font-size:13px;background:transparent;border:none;color:inherit;padding:2px 4px;border-radius:6px;font-family:inherit;}',
      '.umem-gtitle:focus{outline:1px solid var(--dsw-alias-brand-primary);}',
      '.umem-entry{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 8px;background:var(--dsw-alias-bg-base);}',
      '.umem-entry[data-fit="dropped"]{border-color:var(--dsw-alias-state-warn-primary);}',
      '.umem-entry[data-fit="partial"]{border-color:var(--dsw-alias-state-warn-primary);}',
      '.umem-entryhead{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:11px;color:var(--dsw-alias-label-tertiary);margin-bottom:2px;}',
      '.umem-entry textarea{width:100%;box-sizing:border-box;border:none;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1.55;resize:vertical;min-height:34px;padding:0;}',
      '.umem-entry textarea:focus{outline:none;}',
      '.umem-entry:focus-within{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.umem-chip{font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);}',
      '.umem-chip[data-kind="warn"]{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);}',
      '.umem-chip[data-kind="ok"]{color:var(--dsw-alias-state-success-primary);}',
      '.umem-mini{font-size:11px;padding:2px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit;}',
      '.umem-mini:hover{background:var(--dsw-alias-interactive-hover);}',
      '.umem-meter{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary);}',
      '.umem-meterbar{width:110px;height:6px;border-radius:3px;background:var(--dsw-alias-border-l1);overflow:hidden;}',
      '.umem-meterfill{height:100%;background:var(--dsw-alias-state-success-primary);}',
      // 注入预览：等宽、可滚动，只读，和记忆编辑区视觉上分开。
      '.umem-previewwrap{border-top:1px solid var(--dsw-alias-border-l1);border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);padding:8px 14px;max-height:42%;overflow:auto;}',
      '.umem-previewbar{font-size:11.5px;color:var(--dsw-alias-label-tertiary);margin:2px 0 6px;}',
      '.umem-preview{margin:0 0 8px;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);}',
      '.umem-pin[data-on="1"]{color:var(--dsw-alias-state-success-primary);}',
      '.umem-settings{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:14px;max-width:680px;}',
      '.umem-stale{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;max-width:860px;font-size:13px;line-height:1.6;}',
      '.umem-stale-title{font-weight:600;}',
      '.umem-raw{margin:0;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-l1);white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6;max-height:52vh;overflow:auto;}',
      '.umem-label{display:flex;align-items:center;gap:8px;font-size:13px;}',
      '.umem-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.umem-foot{display:flex;align-items:center;gap:12px;padding:0 24px 18px;flex-wrap:wrap;}',
      '.umem-btn{white-space:nowrap;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 16px;font-size:13px;font-family:inherit;cursor:pointer;background:var(--dsw-specific-button-secondary-fill);color:var(--dsw-alias-label-primary);}',
      '.umem-btn:hover:not(:disabled){background:var(--dsw-specific-button-secondary-fill-hover);}',
      '.umem-btn:disabled{opacity:.5;cursor:default;}',
      '.umem-msg{font-size:12px;color:var(--dsw-alias-label-tertiary);}',
      '.umem-msg[data-kind="ok"]{color:var(--dsw-alias-state-success-primary);}',
      '.umem-msg[data-kind="err"]{color:var(--dsw-alias-state-error-primary);}',
      '.umem-msg[data-warn="1"]{color:var(--dsw-alias-state-warn-primary);}',
      '.umem-center{flex:1;display:flex;align-items:center;justify-content:center;padding:40px;color:var(--dsw-alias-label-secondary);font-size:13px;text-align:center;line-height:1.9;}',
      '.umem-count{display:inline-block;min-width:16px;margin-left:6px;padding:0 5px;border-radius:9px;background:var(--dsw-alias-label-primary,#2b3440);color:var(--dsw-alias-bg-base,#fff);font-size:11px;font-weight:600;line-height:16px;text-align:center;}',
      '.umem-body[data-flat="1"]{padding:10px 24px 0;}',
      '.umem-list{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:12px;}',
      '.umem-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1);}',
      '.umem-card[data-open="1"]{border-color:var(--dsw-alias-brand-primary);}',
      '.umem-cardhead{display:flex;align-items:center;gap:10px;font-size:12px;margin-bottom:8px;}',
      '.umem-id{font-family:ui-monospace,Consolas,monospace;color:var(--dsw-alias-label-tertiary);}',
      '.umem-target{font-weight:600;color:var(--dsw-alias-label-primary);}',
      '.umem-stage{margin-left:auto;color:var(--dsw-alias-label-tertiary);}',
      '.umem-text{margin:0;white-space:pre-wrap;word-break:break-word;font-family:inherit;font-size:13px;line-height:1.7;color:var(--dsw-alias-label-primary);}',
      '.umem-why{margin-top:8px;font-size:12px;color:var(--dsw-alias-label-tertiary);}',
      '.umem-cardfoot{display:flex;gap:10px;margin-top:12px;align-items:flex-start;}',
      '.umem-cardfoot .umem-msg{flex:1;line-height:1.6;}',
      '.umem-note{margin-top:10px;width:100%;box-sizing:border-box;min-height:46px;resize:vertical;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);padding:8px 10px;font-family:inherit;font-size:12px;line-height:1.65;}',
      '.umem-note:focus{outline:none;border-color:var(--dsw-alias-brand-primary);}',
      '.umem-note:disabled{opacity:.6;}',
      '.umem-note::placeholder{color:var(--dsw-alias-label-tertiary);}',
      '.umem-note-ro{margin-top:10px;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;border-left:2px solid var(--dsw-alias-border-l1);padding-left:8px;}',
      '.umem-switch{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:12px;}',
      '.umem-switch .umem-btn{flex:none;}',
      '.umem-switch-note{flex:1 1 240px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);}',
      '.umem-form{flex:none;display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1);}',
      '.umem-formrow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}',
      '.umem-input,.umem-select{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 10px;font-family:inherit;font-size:13px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);}',
      '.umem-input:focus,.umem-select:focus,.umem-bigt:focus{outline:none;border-color:var(--dsw-alias-brand-primary);}',
      '.umem-input:disabled,.umem-select:disabled,.umem-btn:disabled{opacity:.5;}',
      '.umem-bigt{min-height:120px;resize:vertical;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;line-height:1.65;}',
      '.umem-badge{font-size:11px;padding:1px 8px;border-radius:9px;background:var(--dsw-alias-interactive-selected);color:var(--dsw-alias-label-secondary);}',
      '.umem-card[data-muted="1"] .umem-text{opacity:.62;}',
      '.umem-arch{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary);}',
      // The two composer chips. Sized and coloured like the agent-preset seat so
      // they read as control, not as content. The label is the only text; the
      // prefix says which one it is, so a truncation still leaves it identifiable.
      '.umem-chip{display:inline-flex;align-items:center;gap:6px;max-width:180px;height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:13px;line-height:1;cursor:pointer;}',
      '.umem-chip:hover{background:var(--dsw-alias-interactive-hover);color:var(--dsw-alias-label-primary);}',
      '.umem-chip[data-on="1"]{color:var(--dsw-alias-label-primary);}',
      '.umem-chip[data-on="1"] .umem-chip-dot{background:var(--dsw-alias-brand-primary);}',
      '.umem-chip:disabled{opacity:.55;cursor:default;}',
      '.umem-chip-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-border-l2,var(--dsw-alias-border-l1));}',
      '.umem-chip-kind{flex:none;color:var(--dsw-alias-label-tertiary);}',
      '.umem-chip-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.umem-chip-select{max-width:180px;height:28px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:13px;}',
      // The 工作流 tab and the 短期目标 tab: one list of cards per page, each card
      // opens in place. Both pages render the same CSS — the split is data-level.
      '.umem-modes{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:18px;}',
      '.umem-modesec{display:flex;flex-direction:column;gap:10px;}',
      '.umem-sectitle{display:flex;align-items:baseline;gap:10px;font-size:13px;font-weight:600;margin:0;}',
      '.umem-sectitle .umem-sub{font-weight:400;}',
      '.umem-modebody{margin:6px 0 0;white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary);}',
      // 工作流正文的树状预览：骨架层级一眼可见，点标题折叠。只影响「看」，
      // 注入给模型的仍是 textarea 里的原文。
      '.umem-tree{margin:6px 0 0;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);}',
      '.umem-trow{display:flex;gap:5px;align-items:flex-start;padding:1px 0;}',
      '.umem-trow[data-lv="1"]{padding-left:14px;}',
      '.umem-trow[data-lv="2"]{padding-left:28px;}',
      '.umem-trow[data-lv="3"]{padding-left:42px;}',
      '.umem-tbtn{flex:none;width:14px;padding:0;border:0;background:none;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:10px;line-height:20px;cursor:pointer;}',
      '.umem-tlabel{min-width:0;white-space:pre-wrap;word-break:break-word;}',
      '.umem-trow[data-head="1"] .umem-tlabel{font-weight:600;color:var(--dsw-alias-label-primary);}',
      '.umem-trow[data-item="1"] .umem-tlabel::before{content:"· ";color:var(--dsw-alias-label-tertiary);}',
      // 步骤图：详情文件里那些 `## 步骤号` 的投影。点阵底 + 从左往右排（跟流程
      // 走的方向一致），窄侧栏放不下就横向滚动，另配缩放；坐标每次按拓扑层次
      // 现算，不存位置，所以图和 markdown 永远一致。
      // 边框用品牌色：卡片里那块图和正文一眼能分开。
      '.umem-graphwrap{margin:8px 0 0;border:1px solid var(--dsw-alias-brand-primary);border-radius:8px;overflow:auto;background-color:var(--dsw-alias-bg-l1);background-image:radial-gradient(var(--dsw-alias-border-l2) 1px, transparent 1px);background-size:14px 14px;}',
      '.umem-graph{display:block;}',
      '.umem-graphtool{display:flex;gap:6px;align-items:center;margin:8px 0 0;}',
      '.umem-graphtool .umem-mini{border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:1px 8px;line-height:18px;color:var(--dsw-alias-label-secondary);}',
      '.umem-graphtool .umem-mini:hover{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary);}',
      '.umem-graphzoom{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary);}',
      '.umem-linkbtn{border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:1px 8px;line-height:18px;color:var(--dsw-alias-label-secondary);background:transparent;cursor:pointer;font-family:inherit;font-size:12px;}',
      '.umem-linkbtn:hover{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary);}',
      '.umem-linkbtn:disabled{opacity:.45;cursor:default;}',
      '.umem-gbox{fill:var(--dsw-alias-bg-base);stroke:var(--dsw-alias-border-l2);stroke-width:1;}',
      '.umem-gnode{cursor:pointer;}',
      '.umem-gnode:hover .umem-gbox{stroke:var(--dsw-alias-brand-primary);}',
      '.umem-gnode[data-picked="1"] .umem-gbox{stroke:var(--dsw-alias-brand-primary);stroke-width:2;}',
      '.umem-gnode[data-broken="1"] .umem-gbox{stroke:var(--dsw-alias-state-error-primary);stroke-dasharray:4 3;}',
      '.umem-gid{font-size:11px;font-weight:600;fill:var(--dsw-alias-label-primary);font-family:inherit;}',
      '.umem-gtitle{font-size:11px;fill:var(--dsw-alias-label-secondary);font-family:inherit;}',
      '.umem-ggate{font-size:10px;fill:var(--dsw-alias-state-warn-primary);text-anchor:end;font-family:inherit;}',
      '.umem-gedge{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:1.4;}',
      '.umem-gedge[data-back="1"]{stroke-dasharray:4 3;stroke:var(--dsw-alias-brand-primary);}',
      '.umem-gedge[data-warn="1"]{stroke-dasharray:2 3;stroke:var(--dsw-alias-state-warn-primary);}',
      // 线太细点不中：上面盖一条透明的宽命中带，点它等于点这条边。
      '.umem-gedgehit{fill:none;stroke:transparent;stroke-width:14;pointer-events:stroke;cursor:pointer;}',
      '.umem-gedge[data-seled="1"]{stroke:var(--dsw-alias-brand-primary);stroke-width:2.4;}',
      '.umem-stepedit{margin:8px 0 0;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;display:flex;flex-direction:column;gap:6px;}',
      '.umem-stepedit textarea{width:100%;box-sizing:border-box;font-family:inherit;font-size:12.5px;line-height:1.6;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);resize:vertical;}',
      '.umem-badge[data-warn="1"]{background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-bg-base);}',
      `/* 面板使用宿主主题。以插件实际宽度切换布局，兼容 DSH 自己的侧栏。 */
.umem-root[data-ui]{container:memory / inline-size;--ink:var(--dsw-alias-label-primary);--muted:var(--dsw-alias-label-secondary);--base:var(--dsw-alias-bg-base);--rule:var(--dsw-alias-border-l1);--accent:color-mix(in srgb,#4679e6 84%,var(--ink));--wash:color-mix(in srgb,#6489cb 7%,var(--base));--tint:color-mix(in srgb,#5383eb 13%,var(--base));font-variant-numeric:tabular-nums;}
.umem-head{padding:18px 24px 14px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 18px;align-items:center;background:linear-gradient(105deg,var(--wash),var(--base) 78%);}
.umem-title{display:flex;align-items:center;gap:10px;font-size:21px;letter-spacing:.025em;margin:0;}
.umem-title svg{color:var(--accent);}
.umem-head>.umem-sub{display:flex;flex-wrap:wrap;gap:4px 18px;line-height:1.6;color:var(--muted);grid-column:1/-1;}
.umem-head>.umem-sub span{overflow-wrap:anywhere;}
.umem-switch{display:contents;}
.umem-switch .umem-btn:first-child{grid-column:1;justify-self:start;padding:4px 0;font-size:12px;border:none;background:transparent;}
.umem-switch .umem-dot{margin:0 7px 1px 0;background:var(--dsw-alias-label-tertiary);}
.umem-switch-note{grid-column:1/-1;margin:-5px 0 0;line-height:1.5;}
.umem-switch .umem-btn:nth-last-child(2),.umem-switch .umem-launch{grid-area:1/2;justify-self:end;height:36px;}
.umem-switch .umem-btn:nth-last-child(2){margin-right:120px;background:var(--base);}
.umem-switch .umem-launch,.umem-switch .umem-launch:hover:not(:disabled){display:flex;align-items:center;gap:8px;justify-content:center;width:110px;background:#365fbd;border-color:transparent;color:white;font-weight:600;box-shadow:0 2px 5px #26478720;}
.umem-switch .umem-launch:hover:not(:disabled){background:#284ea5;}
.umem-workspace{display:grid;flex:1;min-height:0;grid-template-columns:158px minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) auto;background:var(--wash);}
.umem-tabs{grid-row:1/-1;display:flex;flex-direction:column;flex-wrap:nowrap;gap:4px;overflow:auto;padding:16px 10px;background:var(--base);border-right:1px solid var(--rule);}
.umem-tab svg{flex:none;}
.umem-tab{display:flex;align-items:center;gap:8px;padding:10px 12px;line-height:19px;font-size:14px;white-space:nowrap;flex-shrink:0;}
.umem-tab[data-break="1"]{margin-top:13px;position:relative;}
.umem-tab[data-break="1"]::before{content:"";position:absolute;top:-10px;left:8px;right:8px;border-top:1px solid var(--rule);}
.umem-tab[data-on="1"]{color:var(--accent);background:var(--tint);border-color:transparent;}
.umem-tab .umem-count{margin-left:auto;}
.umem-hintbar{padding:17px 22px 4px;display:flex;gap:8px 14px;align-items:baseline;flex-wrap:wrap;color:var(--muted);}
.umem-hintbar strong{font-size:18px;line-height:1.4;color:var(--ink);}
.umem-hintbar code{margin-left:auto;font-size:12px;}
.umem-body,.umem-body[data-flat="1"]{min-width:0;padding:10px 20px 14px;}
.umem-entries,.umem-list,.umem-settings{padding:2px 5px 10px 2px;min-width:0;gap:12px;}
.umem-hintbar input.umem-gtitle{flex:none;field-sizing:content;min-width:4em;max-width:100%;padding:0;font-size:18px;line-height:1.4;}
.umem-group{padding:0 2px 4px;border:0;background:none;gap:10px;}
.umem-grouphead input.umem-gtitle{font-size:14px;}
.umem-grouphead::before{content:"";width:3px;height:14px;background:var(--accent);border-radius:3px;}
.umem-entry,.umem-card,.umem-form,.umem-modecard{padding:13px 16px 11px;background:var(--base);border-radius:12px;box-shadow:0 2px 5px rgba(20,38,74,.035);}
.umem-card[data-open="1"]{border-color:var(--rule);box-shadow:inset 3px 0 var(--accent);}
.umem-entryhead{font-size:12px;color:var(--muted);margin-bottom:6px;}
.umem-entryhead>span:first-child,.umem-cardhead .umem-id{color:var(--accent);font-weight:600;background:var(--wash);border-radius:5px;padding:2px 7px;}
.umem-entry textarea,.umem-text,.umem-input,.umem-select,.umem-bigt{font-size:14px;line-height:1.65;}
.umem-entry textarea{display:block;}
.umem-cardhead,.umem-sectitle{font-size:15px;}
.umem-meter{color:var(--muted);flex-wrap:wrap;}
.umem-meterbar{width:90px;height:4px;}
.umem-foot{padding:12px 20px;gap:10px;border-top:1px solid var(--rule);background:var(--base);}
.umem-foot .umem-msg{flex:1 1 220px;line-height:1.65;}
.umem-previewwrap{flex:0 1 auto;max-height:30%;}
.umem-workspace button:focus-visible,.umem-head button:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;}
@container memory (min-width:910px){
.umem-head{grid-template-columns:auto minmax(0,1fr) auto;gap:6px 20px;}
.umem-switch .umem-btn:first-child{grid-area:2/1;}
.umem-switch-note{grid-area:2/2/3/4;margin:0;}
.umem-head>.umem-sub{grid-area:1/2;flex-direction:column;gap:0;}
.umem-switch .umem-btn:nth-last-child(2),.umem-switch .umem-launch{grid-area:1/3;}
}
@container memory (max-width:760px){
.umem-workspace{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto minmax(0,1fr) auto;}
.umem-tabs{grid-row:1;flex-direction:row;flex-wrap:wrap;padding:6px 10px;gap:2px;max-height:92px;border:0;border-bottom:1px solid var(--rule);}
.umem-tab,.umem-tab[data-break="1"]{font-size:13px;padding:4px 8px;margin:0;}
.umem-tab svg,.umem-tab[data-break="1"]::before{display:none;}
.umem-head,.umem-foot,.umem-body,.umem-body[data-flat="1"],.umem-hintbar{padding:9px 12px;}
.umem-head{gap:5px;}
.umem-switch-note{margin:0;}
.umem-hintbar{padding-bottom:0;}
.umem-foot{max-height:20vh;overflow:auto;}
}
@container memory (max-width:450px){
.umem-switch .umem-btn:nth-last-child(2),.umem-switch .umem-launch{grid-area:2/1/3/3;}
.umem-head>.umem-sub{grid-row:3;}
.umem-title{grid-column:1/-1;}
}`,
      // 记忆海：一块自己的夜空。这是全屏浮层，不跟 DSH 主题走——深底才能
      // 分出星点的远近明暗；面板其余部分仍然用主题 token，不受影响。
      `.umem-sea{position:fixed;inset:0;z-index:2147483000;background:radial-gradient(ellipse at 47% 47%,rgb(17,36,64) 0%,#0a1529 48%,#060c19 88%);color:#dbe7fc;overflow:hidden;font-variant-numeric:tabular-nums;}
.umem-sea canvas{position:absolute;inset:0;width:100%;height:100%;display:block;cursor:default;touch-action:none;}
.umem-seatop{position:absolute;top:46px;left:32px;right:110px;pointer-events:none;text-shadow:0 1px 5px #050811;}
.umem-seatop h2{display:flex;align-items:center;gap:10px;margin:0 0 6px;font-size:23px;font-weight:600;letter-spacing:.08em;color:#f2f6ff;}
.umem-seatop svg{color:#88b9ff;}
.umem-seasub{font-size:12px;color:#9caec9;line-height:1.6;}
.umem-seastats{margin-top:12px;display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:#96abc9;}
.umem-seastats b{font-size:17px;color:#e2edff;font-weight:550;}
.umem-seaclose{position:absolute;top:56px;right:28px;border:1px solid #354765;background:#0e1a2c;color:#d2e3ff;border-radius:9px;padding:7px 16px;font-size:13px;cursor:pointer;font-family:inherit;}
.umem-seaclose:hover{background:#253950;color:#fff;}
.umem-sealegend{position:absolute;left:16px;right:16px;bottom:46px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap;pointer-events:none;}
.umem-seachip{pointer-events:auto;white-space:nowrap;display:inline-flex;align-items:center;gap:7px;border:1px solid #293751;background:#091425;color:#a4b3ce;border-radius:8px;padding:7px 11px;font-size:12px;cursor:pointer;font-family:inherit;}
.umem-seachip[data-on="1"]{color:#e8eeff;border-color:color-mix(in srgb,var(--kind) 28%,#0d182b);background:color-mix(in srgb,var(--kind) 8%,#0d182b);}
.umem-seachip[data-on="0"] .umem-seadot{opacity:.25;}
.umem-seachip:hover{border-color:var(--kind);}
.umem-seadot{width:7px;height:7px;border-radius:50%;}
.umem-seacount{color:var(--kind);}
.umem-seahint{position:absolute;left:0;right:0;text-align:center;bottom:16px;font-size:12px;color:#9daec7;pointer-events:none;}
.umem-seacard{position:absolute;right:28px;top:122px;max-height:calc(100% - 265px);width:min(320px,38vw);display:flex;flex-direction:column;border:1px solid #334765;background:linear-gradient(155deg,color-mix(in srgb,var(--kind) 11%,#0c172a),#0c172a 62%);box-shadow:0 14px 45px #03081166;border-radius:16px;padding:17px 20px;box-sizing:border-box;}
.umem-seakind{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:600;color:var(--kind);}
.umem-seakind::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--kind);}
.umem-seakind button{margin-left:auto;border:none;border-radius:6px;background:none;color:#acbdd9;cursor:pointer;font:20px/24px system-ui;padding:0 5px;}
.umem-seakind button:hover{background:#ffffff18;color:white;}
.umem-seawhere{font-size:18px;font-weight:600;color:#f1f6ff;margin:12px 0 8px;overflow-wrap:anywhere;overflow:auto;max-height:25%;}
.umem-seakind + .umem-seatext{margin-top:14px;}
.umem-seatext{font-size:15px;line-height:1.85;color:#d8e5f9;white-space:pre-wrap;overflow-wrap:anywhere;overflow:auto;min-height:0;}
.umem-seameta{margin-top:20px;padding-top:12px;border-top:1px solid #ffffff20;display:flex;gap:16px;flex-wrap:wrap;color:#a7bbdb;font-size:12px;}
.umem-port{fill:var(--dsw-alias-brand-primary);stroke:var(--dsw-alias-bg-base);stroke-width:2px;cursor:crosshair;}
.umem-port:hover{stroke:var(--dsw-alias-brand-primary);stroke-width:5px;}
.umem-visual[data-wide="1"]{position:fixed;z-index:2147483000;inset:3vh 3vw;overflow:auto;box-shadow:0 0 0 100vmax #06132a80;background:var(--dsw-alias-bg-base);}
.umem-visual[data-wide="1"]>.umem-dbar:first-child{position:sticky;top:-12px;background:var(--dsw-alias-bg-base);padding:8px 0;z-index:1;}
.umem-dbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;}
.umem-dbar .umem-input{flex:1 1 12em;min-width:0;}
.umem-designer{flex:none;min-width:0;margin:4px 0;padding:0;border:0;color:var(--dsw-alias-label-primary);}
.umem-visual details{margin:5px 0;font-size:13px;color:var(--dsw-alias-label-secondary);}
.umem-visual summary{cursor:pointer;}
.umem-designer .umem-graphwrap{max-height:36vh;min-height:94px;border-color:var(--dsw-alias-border-l2);border-radius:12px;}
.umem-gnode[data-linked="1"] .umem-gbox{stroke:rgb(22,158,148);stroke-width:2;}
.umem-gnode:focus-visible .umem-gbox{stroke:var(--dsw-alias-brand-primary);stroke-width:3;}
.umem-dhint,.umem-dwarn{font-size:13px;color:var(--dsw-alias-label-secondary);margin:8px 0;line-height:1.6;}
.umem-dwarn{color:var(--dsw-alias-state-error-primary);}
.umem-inspector{margin-top:10px;border:1px solid var(--dsw-alias-border-l2);border-left:3px solid var(--dsw-alias-brand-primary);border-radius:10px;padding:12px 14px;font-size:13px;}
.umem-inspector strong{color:var(--dsw-alias-brand-primary);}
.umem-inspector .umem-dbody{margin-top:8px;min-height:68px;}
.umem-drow{margin-top:6px;}
.umem-drow span{width:min(180px,40%);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.umem-root .umem-btn[data-active="1"]{color:var(--dsw-alias-label-primary,#21304a);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4779ee) 17%,var(--dsw-alias-bg-base,#fff));border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4779ee) 48%,var(--dsw-alias-border-l1,#ccd4e0));font-weight:600;}
.umem-root .umem-btn[data-active="1"]:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4779ee) 25%,var(--dsw-alias-bg-base,#fff));}
.umem-root .umem-btn:disabled{opacity:.62;cursor:not-allowed;}
.umem-context,.umem-catalog,.umem-sources{font-size:13px;color:var(--ink);line-height:1.55;min-width:0;}
.umem-context{background:var(--wash);border:1px solid var(--rule);border-radius:12px;padding:12px 14px;display:grid;gap:9px;}
.umem-context-note,.umem-skill small{font-size:12px;line-height:1.6;color:var(--muted);overflow-wrap:anywhere;}
.umem-line,.umem-skill{display:flex;align-items:center;flex-wrap:wrap;gap:8px;}
.umem-context .umem-btn,.umem-catalog .umem-btn{padding:6px 11px;font-size:12px;}
.umem-line label{color:var(--muted);font-size:12px;}
.umem-field{font:inherit;font-size:13px;min-width:0;max-width:100%;padding:6px 10px;color:var(--ink);background:var(--base);border:1px solid var(--rule);border-radius:8px;}
select.umem-field{max-width:min(36cqw,210px);cursor:pointer;text-overflow:ellipsis;}
.umem-root :is(.umem-field,.umem-btn,summary):focus-visible{outline:2px solid var(--accent);outline-offset:2px;}
.umem-tag{font-size:12px;font-weight:550;max-width:100%;overflow-wrap:anywhere;background:var(--tint);padding:3px 9px;border-radius:6px;}
.umem-subform{display:grid;gap:8px;border-top:1px solid var(--rule);padding-top:9px;}
.umem-catalog{flex:1;overflow:auto;padding:1px 5px 16px 1px;}
.umem-sources{padding:9px 12px;border-radius:8px;background:var(--wash);}
.umem-sources summary{cursor:pointer;color:var(--muted);font-weight:550;}
.umem-sources>*+*{margin-top:10px;}
.umem-searchrow{margin:12px 0;}
.umem-group-label{font-size:12px;font-weight:600;margin:17px 0 8px;color:var(--muted);}
.umem-skill{padding:12px 13px;border:1px solid var(--rule);border-radius:11px;margin-top:7px;align-items:flex-start;gap:12px;}
.umem-skill[data-picked="1"]{border-color:color-mix(in srgb,var(--accent) 48%,var(--rule));background:var(--wash);}
.umem-skill strong{overflow-wrap:anywhere;font-size:14px;font-weight:600;}
.umem-skill small{font-size:11px;}
.umem-skill .umem-context-note{margin:3px 0;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;}
.umem-hint-preview{font-size:12px;background:var(--base);padding:10px 12px;border-radius:8px;max-height:145px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin:0;}
.umem-spin-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;}
.umem-spin-head{padding:14px 16px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.umem-spin-title{font-size:14px;font-weight:600;margin:0 0 4px;}
.umem-spin-sub{font-size:12px;color:var(--dsw-alias-label-tertiary);word-break:break-all;line-height:1.5;}
.umem-spin-body{flex:1;min-height:0;overflow:auto;padding:8px 10px;}
.umem-spin-item{display:flex;gap:8px;align-items:flex-start;padding:8px 8px;border-radius:8px;}
.umem-spin-item:hover{background:var(--dsw-alias-interactive-hover);}
.umem-spin-item[data-on="1"]{background:var(--dsw-alias-interactive-selected);}
.umem-spin-tags{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:3px;}
.umem-spin-tag{font-size:11px;line-height:1.5;padding:1px 7px;border-radius:9px;background:var(--dsw-alias-interactive-selected);color:var(--dsw-alias-label-primary);white-space:nowrap;}
.umem-spin-name{font-size:11px;color:var(--dsw-alias-label-tertiary);word-break:break-all;font-family:ui-monospace,Consolas,"Courier New",monospace;}
.umem-spin-input{flex:1;min-width:0;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:4px 8px;font-size:12px;font-family:inherit;}
.umem-spin-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary);}
.umem-spin-btn{flex:none;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:4px 10px;font-size:12px;font-family:inherit;cursor:pointer;background:var(--dsw-specific-button-secondary-fill);color:var(--dsw-alias-label-primary);}
.umem-spin-btn:hover{background:var(--dsw-specific-button-secondary-fill-hover);}
.umem-spin-btn[data-on="1"]{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);border-color:transparent;}
.umem-spin-msg{padding:8px 16px;font-size:12px;color:var(--dsw-alias-label-tertiary);border-top:1px solid var(--dsw-alias-border-l1);}
.umem-spin-msg[data-kind="err"]{color:var(--dsw-alias-state-error-primary);}
.umem-spin-msg[data-kind="ok"]{color:var(--dsw-alias-state-success-primary);}
.umem-spin-empty{padding:24px 16px;color:var(--dsw-alias-label-tertiary);text-align:center;line-height:1.8;font-size:12px;}
.umem-body[data-context="1"]{flex-direction:column;gap:10px;overflow:auto;}
.umem-body[data-context="1"]>*{flex-shrink:0;min-width:0;}
.umem-body[data-context="1"]>:is(.umem-list,.umem-entries){flex:1 0 200px;}
.umem-settings>.umem-context{margin-bottom:12px;}
.umem-pick-item>span:first-child{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}
.umem-pick:focus-visible,.umem-pick-item:focus-visible{outline:2px solid var(--dsw-alias-label-secondary);outline-offset:-2px;}
@container memory (width < 480px){.umem-context,.umem-skill{padding:9px;gap:7px;}.umem-skill .umem-btn{padding:5px 8px;}.umem-context .umem-line{gap:6px;}}


.umem-seacard{overflow:auto;}
.umem-seacard[data-edit="1"]{width:min(420px,calc(100% - 40px));max-height:calc(100% - 214px);top:94px;}
.umem-seadraft{display:block;resize:vertical;border:1px solid #6788ba;outline:none;background:#0a162a;color:#e0edff;padding:10px 12px;font-family:inherit;font-size:15px;line-height:1.7;border-radius:9px;min-height:96px;box-sizing:border-box;margin:10px 0 0;width:100%;}
input.umem-seadraft{min-height:38px;}
.umem-seadraft:focus{border-color:#86bdff;}
.umem-seaactions{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-top:14px;}
.umem-seaactions button{background:#203958;border:1px solid #42618b;border-radius:8px;color:#e7efff;cursor:pointer;font:inherit;font-size:13px;padding:7px 14px;}
.umem-seaactions button:first-child{background:#9accff;color:#08192f;border-color:transparent;font-weight:600;}
.umem-seaactions button:disabled{opacity:.55;cursor:default;}
.umem-seanotice{font-size:13px;color:#9bdad4;margin-top:10px;}
.umem-seanotice[role="alert"]{color:#ffc19f;}
@media(max-height:520px){.umem-seacard[data-edit="1"]{top:12px;max-height:calc(100% - 36px);}}

.umem-seabad{position:absolute;inset:0;display:grid;place-items:center;color:#ff9a9a;font-size:13px;pointer-events:none;}
@media(max-width:960px){.umem-sealegend{max-width:610px;margin:auto;}.umem-seatop{left:20px;}.umem-seacard{right:16px;}}
@media(max-width:540px){.umem-seachip{font-size:11px;padding:4px 6px;gap:4px;}.umem-seacard{width:calc(100% - 32px);}.umem-seahint{font-size:10px;}.umem-seastats{gap:7px;}}`,
      '.umem-modecard[data-on="1"]{border-color:var(--dsw-alias-brand-primary);}',
      '.umem-btnRow{display:flex;gap:8px;flex-wrap:wrap;align-items:center;}',
      '.umem-mini{border:none;background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:12px;cursor:pointer;padding:2px 4px;border-radius:5px;}',
      '.umem-mini:hover{background:var(--dsw-alias-interactive-hover);color:var(--dsw-alias-label-primary);}',
      '.umem-mini[data-danger="1"]:hover{color:var(--dsw-alias-state-error-primary);}',
    ].join('\n');

    async function call(action, extra) {
      const response = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.assign({ action: action, sessionId: activeSession }, extra || {})),
      });
      return await response.json();
    }

    function Icon(props) {
      const size = typeof props.size === 'number' ? props.size : 16;
      // Pending count, for the red dot. The sidebar gives this cell only
      // `size`/`active`, so the count is fetched here and refreshed on a slow
      // timer plus the event the panel fires after every decision.
      const [pending, setPending] = useState(0);
      const [dotOn, setDotOn] = useState(() => readUi().dot !== false);

      useEffect(() => {
        const sync = () => setDotOn(readUi().dot !== false);
        window.addEventListener('umem-ui-changed', sync);
        window.addEventListener('storage', sync);
        return () => {
          window.removeEventListener('umem-ui-changed', sync);
          window.removeEventListener('storage', sync);
        };
      }, []);

      useEffect(() => {
        if (!dotOn) {
          setPending(0);
          return undefined;
        }
        let alive = true;
        const tick = async () => {
          try {
            const data = await call('suggestions');
            if (alive && data && data.ok === true) {
              setPending(typeof data.pending === 'number' ? data.pending : 0);
            }
          } catch (error) {
            /* the dot is a hint: a failed poll leaves it as it was */
          }
        };
        void tick();
        // 10s: slow enough to be free next to the panel's 5s poll, fast enough
        // that a proposal shows up while the user is still in the conversation.
        const timer = window.setInterval(tick, 10000);
        const refresh = () => {
          void tick();
        };
        window.addEventListener('umem-suggestions-changed', refresh);
        return () => {
          alive = false;
          window.clearInterval(timer);
          window.removeEventListener('umem-suggestions-changed', refresh);
        };
      }, [dotOn]);

      return h(
        'span',
        { className: 'umem-iconwrap', style: { display: 'inline-flex', position: 'relative' } },
        h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            'aria-hidden': true,
            style: { display: 'block' },
          },
          h('path', {
            d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15.5H6.5A2.5 2.5 0 0 0 4 21z',
            stroke: 'currentColor',
            strokeWidth: 1.6,
            strokeLinejoin: 'round',
          }),
          h('path', {
            d: 'M8 7.5h7M8 11h5',
            stroke: 'currentColor',
            strokeWidth: 1.6,
            strokeLinecap: 'round',
          }),
        ),
        dotOn && pending > 0
          ? h('span', { className: 'umem-badge', title: pending + ' 条待确认建议' })
          : null,
      );
    }

    // 工作流正文的大纲解析。只用于「看」——注入给模型的始终是原文，树只是
    // 把 `##` 标题、`-` 列表和缩进画出来，让人一眼看出骨架长什么样。
    // 一行一个记录，不做 children 树：折叠时靠 level 判断「它的区域到哪结束」。
    function outlineRows(text) {
      const rows = [];
      const lines = String(text || '').split(/\r?\n/);
      let headLevel = 0;
      for (const raw of lines) {
        const line = raw.replace(/\s+$/, '');
        if (line.trim() === '') continue;
        const heading = line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
          headLevel = Math.min(3, heading[1].length - 1);
          rows.push({ level: headLevel, kind: 'head', text: heading[2].trim() });
          continue;
        }
        const item = line.match(/^([\t ]*)[-*]\s+(.*)$/);
        if (item) {
          const indent = item[1].replace(/\t/g, '  ').length;
          rows.push({ level: Math.min(3, headLevel + 1 + Math.floor(indent / 2)), kind: 'item', text: item[2].trim() });
          continue;
        }
        rows.push({ level: Math.min(3, headLevel), kind: 'text', text: line.trim() });
      }
      return rows;
    }

    // 被折叠的标题盖住的行不画。一个标题的「区域」到下一个同级或更高级的标题
    // 为止——markdown 本来就是这个语义。
    function visibleOutline(rows, collapsed) {
      const out = [];
      let hidden = -1;
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (hidden >= 0) {
          if (row.kind === 'head' && row.level <= hidden) hidden = -1;
          else continue;
        }
        out.push(index);
        if (row.kind === 'head' && collapsed[index] === true) hidden = row.level;
      }
      return out;
    }

    const MAX_TREE_ROWS = 400;

    function ModeTree(props) {
      const rows = outlineRows(props.text);
      const [collapsed, setCollapsed] = useState({});
      if (rows.length === 0) return null;
      const shown = visibleOutline(rows, collapsed);
      const cut = shown.length > MAX_TREE_ROWS;
      const list = cut ? shown.slice(0, MAX_TREE_ROWS) : shown;
      const toggle = function (index) {
        setCollapsed(function (prev) {
          const next = Object.assign({}, prev);
          if (next[index] === true) delete next[index];
          else next[index] = true;
          return next;
        });
      };
      const nodes = list.map(function (index) {
        const row = rows[index];
        const hasKids =
          row.kind === 'head' &&
          index + 1 < rows.length &&
          !(rows[index + 1].kind === 'head' && rows[index + 1].level <= row.level);
        return h(
          'div',
          { key: index, className: 'umem-trow', 'data-lv': String(row.level), 'data-head': row.kind === 'head' ? '1' : '0', 'data-item': row.kind === 'item' ? '1' : '0' },
          hasKids
            ? h(
                'button',
                {
                  className: 'umem-tbtn',
                  title: collapsed[index] === true ? '展开' : '折叠',
                  onClick: function () { toggle(index); },
                },
                collapsed[index] === true ? '▸' : '▾',
              )
            : h('span', { className: 'umem-tbtn' }),
          h('span', { className: 'umem-tlabel' }, row.text),
        );
      });
      return h(
        'div',
        { className: 'umem-tree' },
        nodes,
        cut ? h('div', { className: 'umem-msg' }, '（只画了前 ' + MAX_TREE_ROWS + ' 行，其余在正文里看）') : null,
      );
    }

    // ---------- 步骤图：把详情文件画成一张从上往下的流程图 ----------
    // 文本是真相，图是投影：节点 = `## 步骤号 标题`，边 = 标题下的 `next:`，
    // 没写 next: 的步骤按文件顺序串成一条链（单链零成本）。坐标每次按拓扑
    // 层次现算、不落盘，所以图永远不会和 markdown 不一致，改文字图就跟着变。
    const GRAPH_NODE_W = 152;
    const GRAPH_NODE_H = 54;
    const GRAPH_GAP_X = 42;
    const GRAPH_GAP_Y = 46;
    const GRAPH_PAD = 14;
    // 与 host 的 STEP_END_IDS 同义：这些出边意思是「到此为止」，不是某个步骤。
    const GRAPH_END = ['-', 'end', '结束'];

    // 括号里的逗号属于条件，不是分支分隔符（和 host 的 splitEdgePieces 同规则）。
    function splitEdges(value) {
      const out = [];
      let depth = 0;
      let piece = '';
      for (const ch of String(value || '')) {
        if (ch === '（' || ch === '(') {
          depth += 1;
          piece += ch;
        } else if (ch === '）' || ch === ')') {
          depth = Math.max(0, depth - 1);
          piece += ch;
        } else if (depth === 0 && '|｜,，;；'.includes(ch)) {
          out.push(piece);
          piece = '';
        } else {
          piece += ch;
        }
      }
      out.push(piece);
      return out;
    }

    function stepTargets(value) {
      const out = [];
      for (const piece of splitEdges(value)) {
        const text = piece.trim();
        if (text === '') continue;
        let id = text;
        let when = '';
        const bracket = text.match(/^(.*?)\s*[（(]\s*(.*?)\s*[）)]\s*$/);
        if (bracket) {
          id = bracket[1].trim();
          when = bracket[2].trim();
        }
        const colon = id.match(/^([^\s:：]+?)\s*[:：]\s*(.+)$/);
        if (colon && when === '') {
          id = colon[1].trim();
          when = colon[2].trim();
        }
        if (id !== '') out.push({ id: id, when: when });
      }
      return out;
    }

    // 与 host 的 detailNodes 同一套规则：只在标题下面、正文第一行之前认
    // `next:` / `gate:`，正文里的同名文字原样留着。
    function stepNodes(text) {
      const nodes = [];
      let current = null;
      let header = false;
      for (const raw of String(text || '').split(/\r?\n/)) {
        const heading = raw.match(/^(#{2,3})\s+(.*)$/);
        if (heading) {
          const title = heading[2].trim();
          current = { id: title.split(/\s+/)[0], title: title, body: [], next: [], gate: '' };
          nodes.push(current);
          header = true;
          continue;
        }
        if (current === null) continue;
        if (header && raw.trim() !== '') {
          const next = raw.match(/^\s*next\s*[:：]\s*(.*)$/i);
          if (next) {
            current.next = stepTargets(next[1]);
            continue;
          }
          const gate = raw.match(/^\s*gate\s*[:：]\s*(.*)$/i);
          if (gate) {
            current.gate = gate[1].trim();
            continue;
          }
          header = false;
        }
        current.body.push(raw);
      }
      return nodes.map(function (node) {
        return Object.assign({}, node, { body: node.body.join('\n').trim() });
      });
    }

    function stepLayout(nodes, explicit) {
      const known = Object.create(null);
      nodes.forEach(function (node) { known[node.id] = true; });
      const edges = [];
      nodes.forEach(function (node, index) {
        const targets = explicit || node.next.length > 0
          ? node.next
          : index + 1 < nodes.length ? [{ id: nodes[index + 1].id, when: '' }] : [];
        targets.forEach(function (target) {
          if (GRAPH_END.indexOf(target.id) >= 0) {
            edges.push({ from: node.id, to: target.id, when: target.when, broken: false, end: true });
            return;
          }
          edges.push({ from: node.id, to: target.id, when: target.when, broken: known[target.id] !== true, end: false });
        });
      });
      // 分叉时每条出边都该带条件：留空的那条，模型只能猜。只标黄线，不拦保存。
      const outCount = Object.create(null);
      edges.forEach(function (edge) {
        if (edge.end || edge.broken) return;
        outCount[edge.from] = (outCount[edge.from] || 0) + 1;
      });
      edges.forEach(function (edge) {
        edge.warn = !edge.end && !edge.broken && String(edge.when || '').trim() === '' && (outCount[edge.from] || 0) > 1;
      });
      // 先标出 DFS 回边，再在剩下的有向无环图上计算最长层级。环不会吞掉空列。
      const layer = Object.create(null), active = new Set(), seen = new Set(), order = [];
      const outgoing = new Map(nodes.map(n => [n.id, []]));
      for (const e of edges) if (!e.end && !e.broken) outgoing.get(e.from).push(e);
      const rank = new Map(nodes.map((n,i)=>[n.id,i]));
      const reachable = (from,to) => {
        const pending = [from], visited = new Set();
        while (pending.length) {
          const v = pending.pop();
          if (v === to) return true;
          if (visited.has(v)) continue;
          visited.add(v);
          for (const edge of outgoing.get(v)) if (!edge.back) pending.push(edge.to);
        }
        return false;
      };
      for (const e of edges)
        if (!e.end && !e.broken && rank.get(e.to)<=rank.get(e.from) && reachable(e.to,e.from)) e.back = true;
      for (const node of nodes) {
        if (seen.has(node.id)) continue;
        const stack = [{id:node.id, at:0}];
        while (stack.length) {
          const frame = stack[stack.length-1];
          const id = frame.id;
          seen.add(id); active.add(id); layer[id] = 0;
          const edge = outgoing.get(id)[frame.at++];
          if (!edge) { order.push(id); active.delete(id); stack.pop(); continue; }
          if (edge.back) continue;
          if (active.has(edge.to)) edge.back = true;
          else if (!seen.has(edge.to)) stack.push({id:edge.to, at:0});
        }
      }
      for (const id of order.reverse()) {
        for (const edge of outgoing.get(id)) if (!edge.back) layer[edge.to] = Math.max(layer[edge.to], layer[id]+1);
      }
      const rows = {};
      let broken = Object.create(null);
      edges.forEach(function (edge) { if (edge.broken) broken[edge.from] = true; });
      nodes.forEach(function (node) {
        if (!rows[layer[node.id]]) rows[layer[node.id]] = [];
        rows[layer[node.id]].push(node.id);
      });
      const placed = [];
      const levels = Object.keys(rows).map(Number).sort(function (a, b) { return a - b; });
      let widest = 1;
      // 横向：层次决定列（左→右），同一层的多个节点竖着排。回边从底部绕，
      // 所以底部留一条 34px 的走线带。
      levels.forEach(function (level) {
        widest = Math.max(widest, rows[level].length);
        rows[level].forEach(function (id, row) {
          placed.push({
            id: id,
            layer: level,
            x: GRAPH_PAD + level * (GRAPH_NODE_W + GRAPH_GAP_X),
            y: GRAPH_PAD + row * (GRAPH_NODE_H + GRAPH_GAP_Y),
          });
        });
      });
      const back = edges.filter(function (edge) {
        return !edge.broken && !edge.end && layer[edge.to] <= layer[edge.from];
      });
      return {
        nodes: placed,
        edges: edges,
        broken: broken,
        width: GRAPH_PAD * 2 + levels.length * (GRAPH_NODE_W + GRAPH_GAP_X) - GRAPH_GAP_X,
        height: GRAPH_PAD * 2 + widest * (GRAPH_NODE_H + GRAPH_GAP_Y) - GRAPH_GAP_Y + (back.length ? 28 + Math.min(back.length,6)*11 : 0),
      };
    }

    function clipTitle(title, max) {
      const chars = Array.from(title);
      return chars.length > max ? chars.slice(0, max).join('') + '…' : title;
    }

    // 图形稿在提交之前只存在当前表单。编辑旧图时只改实际变更的段，保留前言、标题级别和原来的隐式顺序。
    function graphDraft(text) {
      const nodes = stepNodes(text);
      return nodes.map((n, i) => ({
        id: n.id, title: n.title.slice(n.id.length).trim(), body: n.body, gate: n.gate,
        next: n.next.length ? n.next : i + 1 < nodes.length ? [{ id: nodes[i + 1].id, when: '' }] : [],
      }));
    }

    function graphText(source, nodes) {
      const before = graphDraft(source);
      const pieces = source.split(/(?=^#{2,3}\s+.*$)/m);
      const prefix = pieces.length > before.length ? pieces.shift() : '';
      const eol = source.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
      const blocks = nodes.map((n, i) => {
        const old = before.findIndex((b) => b.id === n.id);
        if (old >= 0 && JSON.stringify(before[old]) === JSON.stringify(n) && (n.next.length || i===nodes.length-1 || stepMeta(source,n.id).next)) return pieces[old];
        const level = old < 0 ? '##' : pieces[old].match(/^#+/)[0];
        const lines = [level + ' ' + n.id + (n.title.trim() ? ' ' + n.title.trim() : ''),
          'next: ' + (serializeEdges(n.next) || '-')];
        if (n.gate) lines.push('gate: ' + n.gate);
        if (n.body.trim()) lines.push(n.body.trim().replace(/\r?\n/g, eol));
        return lines.join(eol) + eol + (i + 1 === nodes.length ? '' : eol);
      });
      return [prefix].concat(blocks).reduce((s, part) => s + (s && !s.endsWith('\n') ? eol + eol : '') + part, '');
    }

    function graphOutline(graph) {
      if (!graph.length) return '';
      return '从 ' + graph[0].id + ' 开始。按步骤读取详情，结合当前证据与连线条件选择下一步。遇到确认点先等用户许可。\n' +
        graph.map(n=>'- ' + n.id + ' ' + n.title.trim()).join('\n');
    }

    function graphProblem(nodes) {
      const ids = new Set(nodes.map((node) => node.id));
      if (ids.size !== nodes.length || nodes.some((node) => !node.id || GRAPH_END.includes(node.id)))
        return '存在重复、空白或保留编号，请先在文本编辑中更正。';
      for (const node of nodes) {
        if (/^#{2,3}\s+/m.test(node.body) || /^\s*(gate|next)\s*[:：]/i.test(node.body))
          return node.id + ' 的内容会被识别为另一流程框或条件标记，请换一种写法。';
        if (node.next.some((e) => !ids.has(e.id) && !GRAPH_END.includes(e.id))) return node.id + ' 有失效连线，请移除后重连。';
        const check = stepTargets(serializeEdges(node.next));
        if (check.length !== node.next.length || check.some((e,i) => e.id !== node.next[i].id || e.when !== node.next[i].when.trim()))
          return node.id + ' 的条件无法完整保存，请检查括号与分隔符。';
        for (const edge of node.next) {
          let depth = 0;
          for (const ch of edge.when) {
            if ('(（'.includes(ch)) depth++;
            if (')）'.includes(ch)) depth--;
            if (depth < 0) break;
          }
          if (depth !== 0) return node.id + ' 的条件括号需要成对。';
        }
      }
      return '';
    }

    function GraphDesigner({ form, change, locked }) {
      const nodes = form.graph || graphDraft(form.detail);
      const [link, setLink] = useState(false);
      const [frozen, setFrozen] = useState(null);
      const begin = target => {setFrozen(stepLayout(nodes,true)); change({picked:target});setLink(true);setHint('');setRemove(false);};
      const [hint, setHint] = useState('');
      const [undo, setUndo] = useState([]);
      const [redo, setRedo] = useState([]);
      const [remove, setRemove] = useState(false);
      const last = useRef('');
      const selected = nodes.find((n) => n.id === form.picked) || nodes[0];
      const id = selected && selected.id;
      const label = (n) => n.id + (n.title ? '  ' + n.title : '');
      const button = (title, fn, disabled, active) => h('button', { type: 'button', className: 'umem-btn',
        disabled: !!(disabled || locked), 'data-active': active ? '1' : '0', onClick: fn }, title);
      const snapshot = { graph: nodes, picked: id || '' };
      const commit = (graph, picked, key) => {
        if (locked) return;
        if (!key || key !== last.current) setUndo(undo.slice(-39).concat(snapshot));
        last.current = key || '';
        setRedo([]);
        setRemove(false);
        change({ graph, picked });
      };
      const restore = (from, take, to, put) => {
        change(from[from.length - 1]);
        take(from.slice(0,-1)); put(to.concat(snapshot));
        last.current = ''; setLink(false); setHint(''); setRemove(false);
      };
      const edit = (patch, key) => commit(nodes.map(n => n === selected ? Object.assign({}, n, patch) : n), id, key && id + ':' + key);
      const unlink = (i) => edit({ next: selected.next.filter((_, k) => k !== i) });
      const select = (target) => {
        if (locked) return;
        setHint(''); setRemove(false); last.current = '';
        if (!link || !id) { change({ picked: target }); return; }
        if (target === id) { setLink(false); return; }
        const index = selected.next.findIndex(e => e.id === target);
        if (index >= 0) unlink(index);
        else {
          const next = selected.next.filter(e => !(GRAPH_END.includes(e.id) && !e.when));
          edit({ next: next.concat({ id: target, when: '' }) });
        }
        setHint(id + ' → ' + target + (index >= 0 ? ' 已断开' : ' 已连接'));
      };
      const create = (chain) => {
        const nextId = freshStepId(nodes);
        const next = { id: nextId, title: '', body: '', gate: '', next: [] };
        const updated = nodes.map(n => {
          if (!chain || n !== selected) return n;
          return Object.assign({}, n, { next: n.next.filter(e => !GRAPH_END.includes(e.id) || e.when).concat({ id: nextId, when: '' }) });
        });
        commit(updated.concat(next), nextId);
        setLink(false); setHint('');
      };
      const erase = () => {
        const rest = nodes.filter(n => n !== selected).map(n => Object.assign({}, n, {next:n.next.filter(e => e.id !== id)}));
        commit(rest, rest.length ? rest[0].id : '');
        setLink(false); setHint('');
      };
      const issue = graphProblem(nodes);
      return h('fieldset', { className: 'umem-designer', disabled: locked, onKeyDown: e => {
        if (e.key === 'Escape' && link) { e.stopPropagation(); setLink(false); setHint(''); }
      } },
        h('div', { className: 'umem-dbar' },
          button('＋ 流程框', () => create(false), false, true),
          button('＋ 接下一步', () => create(true), !id),
          button(link ? '结束连线' : '连线', () => { if (link) setLink(false); else begin(id); setHint(''); setRemove(false); }, !id, link),
          button('撤回', () => restore(undo,setUndo,redo,setRedo), !undo.length),
          button('重做', () => restore(redo,setRedo,undo,setUndo), !redo.length)),
        h('div', { className: 'umem-dhint', role: 'status' },
          !id ? '先添加流程框，再填写标题与操作。' : link ?
          '起点 ' + id + '　点目标框连接，再点断开。点起点结束。' + hint :
          '点框编辑，点右侧圆点开始连线。每条线都可填写条件。'),
        id ? h(StepGraph, { nodes, text: '', picked: id, onPick: select, linking: link, begin, frozen:link ? frozen : null,
          onPickEdge: edge => { setLink(false); setHint(''); change({ picked: edge.from }); } }) : null,
        issue && h('div',{role:'alert',className:'umem-dwarn'},issue),
        selected ? h('div', { key:id, className:'umem-inspector' },
          h('div',{className:'umem-dbar'},
            h('strong',null,id),
            h('input',{className:'umem-input umem-dtitle', 'aria-label':'流程框标题', placeholder:'填写流程框标题', value:selected.title,
              onChange:e=>edit({title:e.target.value},'title')}),
            h('label',null,h('input',{type:'checkbox', checked:selected.gate==='user',
              disabled:!!selected.gate && selected.gate!=='user',onChange:e=>edit({gate:e.target.checked?'user':''})}),' 等待用户确认'),
            button(remove?'确认删除及关联线':'删除框',()=>remove?erase():setRemove(true),nodes.length===1 && graphDraft(form.detail).length>0),
            remove && button('保留',()=>setRemove(false))),
          selected.gate && selected.gate!=='user' && h('div',null,'原有确认条件　'+selected.gate),
          h('textarea',{className:'umem-note umem-dbody','aria-label':'流程框内容',placeholder:'这一步要做什么？需要哪些证据？',value:selected.body,
            onChange:e=>edit({body:e.target.value},'body')}),
          h('div',{className:'umem-dhint'}, selected.next.length ? '下一步　·　AI 根据实际情况选择路径' : '终点　·　可继续连线'),
          selected.next.map((edge,i)=>{
            const target = nodes.find(n=>n.id===edge.id);
            const title = target ? label(target) : GRAPH_END.includes(edge.id) ? '结束' : '失效目标 '+edge.id;
            return h('div',{key:i,className:'umem-dbar umem-drow'},
              h('span',{title},'→ '+title),
              h('input',{className:'umem-input','aria-label':'转到 '+edge.id+' 的条件',value:edge.when,
                placeholder:selected.next.length>1?'何时走这条分支？':'进入条件（可选）',
                onChange:e=>edit({next:selected.next.map((v,j)=>j===i?{id:edge.id,when:e.target.value}:v)},'edge'+i)}),
              button('断开',()=>unlink(i)));
          })) : null);
    }


    let graphSerial = 0;
    function StepGraph(props) {
      // 缩放是这张图的观看方式，不进 markdown、也不进 modes.json：刷新或换会话
      // 回到 100%，图本身永远由文本现算。
      const [zoom, setZoom] = useState(1);
      const wrapRef = useRef(null);
      const [marker] = useState(() => 'umem-arrow-' + (++graphSerial));
      const nodes = props.nodes || stepNodes(props.text);
      useEffect(() => {
        if (!props.nodes || !wrapRef.current || props.linking) return;
        const picked = wrapRef.current.querySelector('[data-picked="1"]');
        if (!picked) return;
        const b = picked.getBoundingClientRect(), w = wrapRef.current, a = w.getBoundingClientRect();
        if (b.left < a.left || b.right > a.right) w.scrollLeft += b.left - a.left - 14;
        if (b.top < a.top || b.bottom > a.bottom) w.scrollTop += b.top - a.top - 14;
      }, [props.picked, nodes.length, props.linking]);
      // 空详情也要在编辑表单里留个「加一步」的入口，所以 onAdd 在就不早退。
      if (nodes.length === 0 && !props.onAdd) return null;
      const picked = typeof props.picked === 'string' ? props.picked : '';
      const layout = nodes.length === 0
        ? { nodes: [], edges: [], broken: {}, width: 0, height: 0 }
        : stepLayout(nodes, !!props.nodes);
      if (props.frozen && props.frozen.nodes.length === nodes.length) {
        layout.nodes = props.frozen.nodes;
        layout.width = props.frozen.width;
        layout.height = Math.max(layout.height, props.frozen.height + 40);
      }
      const applyZoom = function (next) {
        const clamped = Math.min(2, Math.max(0.35, next));
        setZoom(Math.round(clamped * 100) / 100);
      };
      const fitZoom = function () {
        const wrap = wrapRef.current;
        if (wrap === null || wrap.clientWidth === 0 || layout.width === 0) return;
        applyZoom((wrap.clientWidth - 4) / layout.width);
      };
      const byId = Object.create(null);
      layout.nodes.forEach(function (item) { byId[item.id] = item; });
      let lane = 0;
      const paths = layout.edges.map(function (edge, index) {
        if (edge.broken || edge.end) return null;
        const from = byId[edge.from];
        const to = byId[edge.to];
        if (from === undefined || to === undefined) return null;
        const isBack = to.layer <= from.layer;
        let d;
        if (isBack) {
          // 回边从底部走线带绕：源节点下边出去、下到带里、横到目标列、顶进目标下边。
          const ry = layout.height - 10 - (lane++ % 6)*11;
          const sx = from.x + GRAPH_NODE_W + 9;
          const tx = to.x - 9;
          d = 'M' + (sx-9) + ',' + (from.y + GRAPH_NODE_H - 12) + ' H' + sx + ' V' + ry + ' H' + tx + ' V' + (to.y + GRAPH_NODE_H-12) + ' h9';
        } else {
          // 横向走线：右边出、左边进，控制点都沿水平方向拉。
          const x1 = from.x + GRAPH_NODE_W;
          const y1 = from.y + GRAPH_NODE_H / 2;
          const x2 = to.x;
          const y2 = to.y + GRAPH_NODE_H / 2;
          const mid = Math.max(18, (x2 - x1) / 2);
          d = 'M' + x1 + ',' + y1 + ' C' + (x1 + mid) + ',' + y1 + ' ' + (x2 - mid) + ',' + y2 + ' ' + x2 + ',' + y2;
        }
        const seled = edge.from === picked || props.edge && props.edge.from === edge.from && props.edge.to === edge.to;
        const pick = function (event) {
          if (event && event.stopPropagation) event.stopPropagation();
          if (props.onPickEdge) props.onPickEdge({ from: edge.from, to: edge.to });
        };
        return [
          h('path', {
            key: 'ge' + index,
            className: 'umem-gedge', markerEnd: 'url(#' + marker + ')',
            'data-back': isBack ? '1' : '0',
            'data-warn': edge.warn ? '1' : '0',
            'data-seled': seled ? '1' : '0',
            d: d,
          }),
          h('path', { key: 'gh' + index, className: 'umem-gedgehit', d: d, onClick: pick }),
        ];
      });
      const boxes = layout.nodes.map(function (item) {
        const node = nodes.filter(function (entry) { return entry.id === item.id; })[0];
        return h(
          'g',
          {
            key: 'gn' + item.id,
            className: 'umem-gnode',
            role: props.onPick ? 'button' : undefined, tabIndex:props.onPick?0:undefined,
            'aria-label': item.id + ' ' + node.title, 'data-id':item.id,
            'data-linked': props.linking && layout.edges.some(e=>e.from===picked && e.to===item.id) ? '1':'0',
            onKeyDown: e=>{if (props.onPick && ['Enter',' '].includes(e.key)) {e.preventDefault();props.onPick(item.id);}},
            transform: 'translate(' + item.x + ',' + item.y + ')',
            'data-picked': item.id === picked ? '1' : '0',
            'data-broken': layout.broken[item.id] ? '1' : '0',
            onClick: function () { if (props.onPick) props.onPick(item.id); },
          },
          h('rect', { className: 'umem-gbox', width: GRAPH_NODE_W, height: GRAPH_NODE_H, rx: 8 }),
          h('text', { className: 'umem-gid', x: 10, y: 21 }, item.id),
          h('text', { className: 'umem-gtitle', x: 10, y: 40 }, clipTitle(props.nodes ? node.title || '填写标题' : node.title.replace(item.id, '').trim() || node.title, 11)),
          props.begin ? h('circle',{ cx: GRAPH_NODE_W,cy:GRAPH_NODE_H/2,r:6,className:'umem-port',
            onClick:e=>{e.stopPropagation();if(props.linking) props.onPick(item.id);else props.begin(item.id);}},
            h('title',null,props.linking?'切换连线':'从这里连线')) : null,
          node.gate !== ''
            ? h('text', { className: 'umem-ggate', x: GRAPH_NODE_W - 8, y: 21 }, '闸')
            : null,
        );
      });
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'umem-graphtool' },
          nodes.length === 0
            ? null
            : [
                h('button', { key: 'zo', className: 'umem-mini', title: '缩小', onClick: function () { applyZoom(zoom - 0.2); } }, '－'),
                h('button', { key: 'zi', className: 'umem-mini', title: '放大', onClick: function () { applyZoom(zoom + 0.2); } }, '＋'),
                h('button', { key: 'zf', className: 'umem-mini', title: '缩到刚好放进卡片宽度', onClick: fitZoom }, '适配'),
              ],
          props.onAdd
            ? h('button', {
                key: 'add',
                className: 'umem-mini',
                title: '加一步：插在选中的步骤后面；没选中就加在末尾',
                onClick: props.onAdd,
              }, '加一步')
            : null,
          h('span', { className: 'umem-graphzoom' }, nodes.length === 0 ? '还没有步骤' : Math.round(zoom * 100) + '%'),
        ),
        nodes.length === 0
          ? null
          : h(
              'div',
              { className: 'umem-graphwrap', ref: wrapRef },
              h(
                'svg',
                {
                  className: 'umem-graph',
                  width: Math.round(layout.width * zoom),
                  height: Math.round(layout.height * zoom),
                  viewBox: '0 0 ' + layout.width + ' ' + layout.height,
                  role: 'img',
                  'aria-label': '工作流步骤图',
                },
                h('defs',null,h('marker',{id:marker,viewBox:'0 0 10 10',refX:10,refY:5,markerUnits:'userSpaceOnUse',markerWidth:9,markerHeight:9,orient:'auto'},
                  h('path',{d:'M0 1 L10 5 L0 9 Z',fill:'var(--dsw-alias-brand-primary)'}))),
                paths,
                boxes,
              ),
            ),
      );
    }

    // 节点正文在 markdown 里的位置：标题行 → 正文首行 → 正文末行（不含尾部空行）。
    // 改正文时只替换这一段，`next:`/`gate:` 与空行原样留着。
    function stepSpan(text, id) {
      const lines = String(text || '').split(/\r?\n/);
      let head = -1;
      let level = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const match = lines[i].match(/^(#{2,3})\s+(.*)$/);
        if (!match) continue;
        if (match[2].trim().split(/\s+/)[0] === id) {
          head = i;
          level = match[1].length;
          break;
        }
      }
      if (head < 0) return null;
      let end = lines.length;
      for (let i = head + 1; i < lines.length; i += 1) {
        const match = lines[i].match(/^(#{1,6})\s+/);
        if (match && match[1].length <= level) {
          end = i;
          break;
        }
      }
      let start = head + 1;
      while (start < end && (lines[start].trim() === '' || /^\s*(next|gate)\s*[:：]/i.test(lines[start]))) start += 1;
      let last = end;
      while (last > start && lines[last - 1].trim() === '') last -= 1;
      return { head: head, start: start, last: last, end: end };
    }

    function stepMeta(text, id) {
      const span = stepSpan(text, id);
      if (span === null) return { next: '', gate: '' };
      const lines = String(text || '').split(/\r?\n/);
      let next = '';
      let gate = '';
      for (let i = span.head + 1; i < span.start; i += 1) {
        const n = lines[i].match(/^\s*next\s*[:：]\s*(.*)$/i);
        if (n) next = n[1].trim();
        const g = lines[i].match(/^\s*gate\s*[:：]\s*(.*)$/i);
        if (g) gate = g[1].trim();
      }
      return { next: next, gate: gate };
    }

    function writeStepBody(text, id, body) {
      const span = stepSpan(text, id);
      if (span === null) return text;
      const lines = String(text || '').split(/\r?\n/);
      const inserted = body === '' ? [] : body.split('\n');
      return lines.slice(0, span.start).concat(inserted, lines.slice(span.last)).join('\n');
    }

    // 改 next / gate：两条都重写成规范形式（next 在前），空值就是删掉那一行。
    function writeStepMeta(text, id, key, value) {
      const span = stepSpan(text, id);
      if (span === null) return text;
      const current = stepMeta(text, id);
      const lines = String(text || '').split(/\r?\n/);
      const flat = String(value).replace(/[\r\n]+/g, ' ');
      const nextVal = key === 'next' ? flat : current.next;
      const gateVal = key === 'gate' ? flat : current.gate;
      const rest = lines.slice(span.head + 1, span.start).filter(function (line) {
        return !/^\s*(next|gate)\s*[:：]/i.test(line);
      });
      const fresh = [];
      if (nextVal.trim() !== '') fresh.push('next: ' + nextVal);
      if (gateVal.trim() !== '') fresh.push('gate: ' + gateVal);
      return lines.slice(0, span.head + 1).concat(fresh, rest, lines.slice(span.start)).join('\n');
    }

    // 连线 = 源节点 next 里的一项。默认顺序连线在文本里没有字，动它的第一下
    // 会把它写成显式的 next，之后就能像别的边一样改条件、换目标。
    function edgeList(text, fromId) {
      const nodes = stepNodes(text);
      const node = nodes.filter(function (entry) { return entry.id === fromId; })[0];
      if (node === undefined) return null;
      let list = node.next.map(function (edge) { return { id: edge.id, when: edge.when }; });
      if (list.length === 0) {
        const at = nodes.indexOf(node);
        if (at + 1 < nodes.length) list = [{ id: nodes[at + 1].id, when: '' }];
      }
      return list;
    }

    function serializeEdges(list) {
      return list.map(function (edge) {
        const when = String(edge.when || '').trim();
        return when === '' ? edge.id : edge.id + '（' + when + '）';
      }).join(' | ');
    }

    function patchEdge(text, fromId, toId, patch) {
      const list = edgeList(text, fromId);
      if (list === null) return text;
      const at = list.findIndex(function (edge) { return edge.id === toId; });
      if (at < 0) return text;
      if (patch.remove) {
        list.splice(at, 1);
        // 删光了写成终点：不然「删掉」会退回默认单链，等于没删。
        return writeStepMeta(text, fromId, 'next', list.length === 0 ? '-' : serializeEdges(list));
      }
      if (typeof patch.when === 'string') {
        list[at].when = patch.when.replace(/[\r\n]+/g, ' ').trim();
      }
      if (typeof patch.to === 'string' && patch.to !== '' && patch.to !== toId) {
        const dup = list.findIndex(function (edge, i) { return i !== at && edge.id === patch.to; });
        if (dup >= 0) list.splice(dup, 1);
        list[at].id = patch.to;
      }
      return writeStepMeta(text, fromId, 'next', serializeEdges(list));
    }

    // 加减步骤：图是文本的投影，所以这两个动作都只改 detail 文本。
    // 加一步 = 插在选中那一步后面；它有显式 next 就把 next 接过来，新节插进
    // 链条中间（选中那步改成只指向新节）；没有显式 next 就靠默认单链自然接上。
    function freshStepId(nodes) {
      const used = {};
      nodes.forEach(function (node) { used[node.id] = true; });
      let n = nodes.length + 1;
      while (used['N' + n]) n += 1;
      return 'N' + n;
    }

    function insertStep(text, afterId, title) {
      const source = String(text || '');
      const nodes = stepNodes(source);
      const id = freshStepId(nodes);
      const span = afterId === '' ? null : stepSpan(source, afterId);
      const meta = span === null ? { next: '' } : stepMeta(source, afterId);
      const lines = source.split(/\r?\n/);
      let merged;
      if (span === null) {
        // 没有选中就加在末尾：前一节靠默认单链接上它。
        const base = source.replace(/\s+$/, '');
        merged = (base === '' ? '' : base + '\n\n') + '## ' + id + ' ' + title + '\n';
      } else {
        const block = [];
        if (span.end > 0 && lines[span.end - 1].trim() !== '') block.push('');
        block.push('## ' + id + ' ' + title);
        if (meta.next.trim() !== '') block.push('next: ' + meta.next.trim());
        block.push('');
        merged = lines.slice(0, span.end).concat(block, lines.slice(span.end)).join('\n');
        if (meta.next.trim() !== '') merged = writeStepMeta(merged, afterId, 'next', id);
      }
      return { text: merged, id: id };
    }

    // 加分叉 = 新建一节放到末尾，再把它接成源节点的**又一条**出边（原来的 next
    // 不动）。和「加一步」的区别：那个把新节嵌进链里，这个让源节点分出去。
    function appendStep(text, title) {
      const source = String(text || '');
      const id = freshStepId(stepNodes(source));
      const base = source.replace(/\s+$/, '');
      const merged = (base === '' ? '' : base + '\n\n') + '## ' + id + ' ' + title + '\n';
      return { text: merged, id: id };
    }

    function addEdge(text, fromId, toId, when) {
      const list = edgeList(text, fromId);
      if (list === null) return text;
      if (list.some(function (edge) { return edge.id === toId; })) return text;
      list.push({ id: toId, when: String(when || '') });
      return writeStepMeta(text, fromId, 'next', serializeEdges(list));
    }

    function branchStep(text, fromId, title) {
      const added = appendStep(text, title === '' ? '新分支' : title);
      return { text: addEdge(added.text, fromId, added.id, ''), id: added.id };
    }

    function removeStep(text, id) {
      const span = stepSpan(text, id);
      if (span === null) return text;
      const lines = String(text || '').split(/\r?\n/);
      let end = span.end;
      // 连同这一节后面的空行一起拿走；前面那行分隔空行留着，两节之间不会多出空格。
      while (end < lines.length && lines[end].trim() === '') end += 1;
      return lines.slice(0, span.head).concat(lines.slice(end)).join('\n');
    }

    function StepEditor(props) {
      const text = String(props.text || '');
      const id = String(props.picked || '');
      const span = stepSpan(text, id);
      if (span === null) return null;
      const node = stepNodes(text).filter(function (entry) { return entry.id === id; })[0];
      if (node === undefined) return null;
      const meta = stepMeta(text, id);
      const change = function (patch) { if (props.onChange) props.onChange(patch); };
      const targets = node.next.map(function (edge) { return edge.id; });
      const candidates = stepNodes(text)
        .map(function (entry) { return entry.id; })
        .filter(function (entry) { return entry !== id && targets.indexOf(entry) < 0; });
      const [linkTo, setLinkTo] = useState('');
      return h(
        'div',
        { className: 'umem-stepedit' },
        h(
          'div',
          { className: 'umem-formrow' },
          h('span', { className: 'umem-badge' }, '步骤 ' + id),
          h('span', { className: 'umem-sub' }, node.title),
          meta.gate !== '' ? h('span', { className: 'umem-badge', 'data-warn': '1' }, '闸门 ' + meta.gate) : null,
          h('button', {
            className: 'umem-linkbtn',
            title: '新建一节，接成这一步的又一条出边（原来的下一步保留），适合分叉',
            onClick: function () {
              const added = branchStep(text, id, '新分支');
              change({ detail: added.text, picked: added.id });
            },
          }, '加分叉'),
          h('button', {
            className: 'umem-mini',
            style: { marginLeft: 'auto' },
            title: '删掉这一节；别的步骤指向它的连线会标红，方便你顺手改掉',
            onClick: function () { if (props.onRemove) props.onRemove(id); },
          }, '删这一步'),
        ),
        node.next.length > 1 && node.next.some(function (edge) { return String(edge.when || '').trim() === ''; })
          ? h('div', { className: 'umem-msg', 'data-warn': '1' }, '这一步有多条出边：每条都写清条件，留空的分支模型只能猜。')
          : null,
        h('textarea', {
          spellCheck: false,
          value: node.body,
          onChange: function (event) { change({ detail: writeStepBody(text, id, event.target.value) }); },
        }),
        h(
          'div',
          { className: 'umem-formrow' },
          h('input', {
            className: 'umem-input',
            style: { flex: 1 },
            spellCheck: false,
            placeholder: '下一步：留空 = 按顺序走下一节；可写 P2 | P3（条件）',
            value: meta.next,
            onChange: function (event) { change({ detail: writeStepMeta(text, id, 'next', event.target.value) }); },
          }),
          h('input', {
            className: 'umem-input',
            style: { width: '88px', flex: 'none' },
            spellCheck: false,
            placeholder: 'gate',
            title: '填 user = 走到这一步必须等用户明确许可',
            value: meta.gate,
            onChange: function (event) { change({ detail: writeStepMeta(text, id, 'gate', event.target.value) }); },
          }),
        ),
        candidates.length === 0
          ? null
          : h(
              'div',
              { className: 'umem-formrow' },
              h('span', { className: 'umem-sub' }, '再连一条到'),
              h('select', {
                className: 'umem-input',
                style: { width: '108px', flex: 'none' },
                value: linkTo,
                title: '选一个已有步骤，把它加成这一步的另一条出边',
                onChange: function (event) { setLinkTo(event.target.value); },
              },
                h('option', { key: 'none', value: '' }, '选一个'),
                candidates.map(function (entry) { return h('option', { key: entry, value: entry }, entry); }),
              ),
              h('button', {
                className: 'umem-linkbtn',
                disabled: linkTo === '',
                onClick: function () {
                  if (linkTo === '') return;
                  change({ detail: addEdge(text, id, linkTo, '') });
                  setLinkTo('');
                },
              }, '连过去'),
            ),
      );
    }

    // 点中一条连线就能在这里改：条件、终点，或者整条删掉。
    function EdgeEditor(props) {
      const text = String(props.text || '');
      const edge = props.edge || null;
      if (edge === null) return null;
      const from = String(edge.from || '');
      const to = String(edge.to || '');
      const list = edgeList(text, from);
      if (list === null) return null;
      const item = list.filter(function (entry) { return entry.id === to; })[0];
      if (item === undefined) return null;
      const nodes = stepNodes(text);
      const change = function (patch) { if (props.onChange) props.onChange(patch); };
      const options = nodes.map(function (node) { return node.id; }).filter(function (id) { return id !== from; });
      return h(
        'div',
        { className: 'umem-stepedit' },
        h(
          'div',
          { className: 'umem-formrow' },
          h('span', { className: 'umem-badge' }, '连线 ' + from + ' → ' + to),
          h('span', { className: 'umem-sub' }, item.when === '' ? '这条还没写条件' : '条件：' + item.when),
          h('button', {
            className: 'umem-mini',
            'data-danger': '1',
            style: { marginLeft: 'auto' },
            title: '删掉这条连线；删到一条不剩时这一步写成终点 -',
            onClick: function () { change({ detail: patchEdge(text, from, to, { remove: true }), edge: null }); },
          }, '删掉这条'),
        ),
        h(
          'div',
          { className: 'umem-formrow' },
          h('input', {
            className: 'umem-input',
            style: { flex: 1 },
            spellCheck: false,
            placeholder: '条件：写给模型看的话，宿主不求值（例如 五项全绿）',
            value: item.when,
            onChange: function (event) {
              change({ detail: patchEdge(text, from, to, { when: event.target.value }) });
            },
          }),
          h('select', {
            className: 'umem-input',
            style: { width: '104px', flex: 'none' },
            title: '换这条线的终点',
            value: to,
            onChange: function (event) {
              const next = event.target.value;
              change({ detail: patchEdge(text, from, to, { to: next }), edge: { from: from, to: next } });
            },
          }, options.map(function (id) { return h('option', { key: id, value: id }, id); })),
        ),
      );
    }

    // One chip, one kind. Reads the session's pick and the current default on
    // mount (and after every choice), writes through `sessionMode`, and never
    // blocks the composer: a failed load leaves a quiet "工作流" button behind.
    // 会话输入框旁的第三个 chip：这条工作流现在走到第几步。数据来自宿主内存里
    // workflow_read 的落点（只记最后一次），所以跳步、回边、临时换分支都只是覆盖，
    // 不会和「计划」打架——这里根本没有计划。层数按详情文本现算，不落盘。
    function StepChip(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const [status, setStatus] = useState(null);
      const [layer, setLayer] = useState(0);

      useEffect(() => {
        if (sessionId === '') return undefined;
        let alive = true;
        const tick = async () => {
          try {
            const result = await call('workflowStatus', { sessionId: sessionId });
            if (alive && result?.ok) setStatus(result.status ?? null);
          } catch (error) {
            /* the chip is optional: no status means nothing to show */
          }
        };
        void tick();
        const timer = setInterval(tick, 5000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [sessionId]);

      const workflowId = status?.workflowId || '';
      const stepId = status?.stepId || '';

      useEffect(() => {
        if (workflowId === '' || stepId === '') return undefined;
        let alive = true;
        call('modeDetail', { id: workflowId })
          .then((result) => {
            if (!alive || !result?.ok) return;
            const placed = stepLayout(stepNodes(result.text || '')).nodes;
            const found = placed.find((node) => node.id === stepId);
            setLayer(found ? found.layer + 1 : 0);
          })
          .catch(() => {
            /* keep the last known layer */
          });
        return () => {
          alive = false;
        };
      }, [workflowId, stepId]);

      if (status === null || stepId === '') return null;
      const done = Array.isArray(status.done) ? status.done : [];
      const flowName = typeof status.workflowName === 'string' ? status.workflowName : '';
      const shown = layer > 0 ? `第${layer}层 ${stepId}` : stepId;
      const title = [
        flowName !== '' ? `工作流：${flowName}` : '工作流',
        `当前：${stepId}`,
        done.length > 0 ? `已完成：${done.join('、')}` : '已完成：还没走到第二步',
      ].join('\n');
      return h(
        'span',
        { className: 'umem-chip', 'data-on': '1', title: title },
        h('span', { className: 'umem-chip-dot' }),
        h('span', { className: 'umem-chip-kind' }, '步骤'),
        h('span', { className: 'umem-chip-name' }, shown),
      );
    }

    const ENV_FILE = 'host-env.md';
    let activeSession = '';
    function bindSession(next) {
      if (activeSession === next) return;
      activeSession = next;
      window.dispatchEvent(new Event('umem-session'));
    }
    async function request(action, args) {
      const data = await call(action, args);
      if (!data?.ok) throw new Error(data?.error || '操作失败，请确认宿主已加载新版插件');
      return data;
    }
    const cxBtn = (label,onClick,active=false,disabled=false,attrs={}) =>
      h('button',{type:'button',className:'umem-btn','data-active':active?'1':'0',disabled,onClick,...attrs},label);
    const cxInput = (name,value,set,props={}) =>
      h('input',{className:'umem-field',placeholder:name,'aria-label':name,value,onChange:e=>set(e.target.value),...props});
    const cxSelect = (name,value,options,set,disabled=false) =>
      h('label',{className:'umem-line'},name,h('select',{className:'umem-field','aria-label':name,value,disabled,
        onChange:e=>set(e.target.value)},options.map(([v,n])=>h('option',{key:v,value:v},n))));
    const cxNote = text => h('div',{className:'umem-context-note'},text);
    const cxRow = (...children)=>h('div',{className:'umem-line'},...children);

    function DeviceBar({info,sid,draft,editing,onPick,onUpdate,onError,settings}) {
      const [form,show]=useState(''),[name,setName]=useState(''),[host,setHost]=useState('');
      const [remote,setRemote]=useState(false),[busy,setBusy]=useState(false);
      if(!info) return null;
      if(info.broken) return cxNote('设备配置异常，已停用环境注入。请先恢复设备配置。');
      const targets=info.devices.map(d=>[d.id,d.name]);
      const selected=info.devices.find(d=>d.id===editing);
      const run=async(action,args)=>{
        if(busy)return;
        setBusy(true);
        try{
          const result=await request(action,{...args,sessionId:sid});
          show('');
          onUpdate(result);
        }catch(err){onError(err.message)}finally{setBusy(false)}
      };
      const edit=kind=>{show(kind);setName(kind==='rename'?selected?.name||'':'');setHost('');setRemote(false)};
      const lock=busy||draft;
      const deviceDefault=cxSelect('默认设备',info.defaultDevice,[[AUTO_PICK,'自动识别'],...targets],
        id=>run('deviceDefault',{id}),lock);
      if(settings)return h('div',{className:'umem-context'},
        cxRow(deviceDefault,cxNote('会话手选优先。自动识别不明确时，不注入设备环境。')));
      const submit=()=>form==='rename'?run('deviceRename',{id:editing,name}):run('deviceCreate',{name,host,remote});
      return h('div',{className:'umem-context'},
        cxRow(h('strong',null,'设备环境'),h('span',{className:'umem-tag'},info.selected.deviceName||info.reason),
          h('span',{style:{flex:1}}),deviceDefault,
          sid?cxSelect('本会话',info.session.device,[['','跟随默认'],[AUTO_PICK,'自动'],[NONE_PICK,'关闭'],...targets],
            id=>run('sessionDevice',{id}),lock):null),
        cxRow(cxSelect('编辑档案',editing,editing?targets:[['','选择设备'],...targets],id=>{show('');onPick(id)},lock),
          cxBtn('＋ 新增设备',()=>edit('create'),form==='create',lock),
          cxBtn('改名',()=>edit('rename'),form==='rename',lock||!selected),
          selected&&editing!=='local'?cxBtn('归档',()=>{if(window.confirm('保留档案文件并从列表收起。手选该设备的会话将关闭环境注入。'))run('deviceArchive',{id:editing,confirm:true})},false,lock):null,
          info.archived.length?cxSelect('恢复','',[['','选择归档'],...info.archived.map(d=>[d.id,d.name])],id=>id&&run('deviceRestore',{id}),lock):null),
        form?h('div',{className:'umem-subform'},
          cxRow(cxInput('设备名称',name,setName,{autoFocus:true,maxLength:40,onKeyDown:e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&name.trim()&&!lock)submit()}}),
            form==='create'?cxInput('主机标识（可选）',host,setHost,{maxLength:128}):null,
            form==='create'?h('label',null,h('input',{type:'checkbox',checked:remote,onChange:e=>setRemote(e.target.checked)}),' 远程'):null,
            cxBtn(form==='create'?'创建设备':'保存名称',submit,true,lock||!name.trim()),cxBtn('取消',()=>show(''))),
          cxNote(form==='create'?'主机标识用于自动匹配，留空时手动选择。创建后可直接填写档案，当前会话保持原选择。':'改名只改变显示名称，原来的档案和会话选择都会保留。')):null,
        editing!==info.selected.device&&selected?cxNote('正在编辑「'+selected.name+'」。预览与对话仍使用上方的设备选择。'):null);
    }

    function SkillCatalog({sid}) {
      const [data,setData]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
      const [query,setQuery]=useState(''),[filter,setFilter]=useState('all'),[path,setPath]=useState('');
      const [editor,setEditor]=useState(null),[expanded,setExpanded]=useState(false);
      const inFlight=useRef(false);
      const run=async(action='skillCatalog',extra={},quiet=false)=>{
        if(inFlight.current)return;
        inFlight.current=true;
        if(!quiet){setBusy(true);setError('')}
        try{
          const result=await request(action,{...extra,sessionId:sid});
          if(action==='skillOpen')setEditor({...result,id:extra.id});
          else setData(result);
          if(action==='skillRootAdd')setPath('');
          if(action==='skillSave')setEditor(null);
          if(action==='skillHint'&&result.chosen.length)setExpanded(true);
        }catch(err){setError(err.message)}finally{inFlight.current=false;setBusy(false)}
      };
      useEffect(()=>{
        const refresh=()=>run('skillCatalog',{refresh:true});
        window.addEventListener('umem-catalog',refresh);
        void run();
        return ()=>window.removeEventListener('umem-catalog',refresh);
      },[sid]);
      useEffect(()=>{
        if(!data?.chosen.length)return;
        const id=setInterval(()=>{if(!document.hidden)void run('skillCatalog',{},true)},4500);
        return ()=>clearInterval(id);
      },[data?.chosen.length]);
      const sources={user:'用户',project:'项目',bundled:'内置',runtime:'运行时',custom:'自定义',plugin:'插件',system:'系统'};
      const chosen=data?.chosen||[];
      const groups=new Map();
      for(const item of data?.items||[]){
        if(filter==='star'&&!item.star||filter==='chosen'&&!chosen.includes(item.identity))continue;
        const source=sources[item.source]||item.source||'其他来源';
        if(![item.name,item.provider,item.description,item.whenToUse,source].join(' ').toLowerCase().includes(query.trim().toLowerCase()))continue;
        if(!groups.has(source))groups.set(source,[]);
        groups.get(source).push(item);
      }
      const hint=i=>run('skillHint',{identity:i.identity});
      return h('div',{className:'umem-catalog'},

        error?h('div',{role:'alert',className:'umem-context-note'},error):null,
        h('div',{className:'umem-context'},
          cxRow(h('strong',null,'下一条消息'),h('span',{className:'umem-tag'},'推荐 '+chosen.length+' / 5'),
            h('span',{style:{flex:1}}),cxBtn(expanded?'收起提示':'预览提示',()=>setExpanded(!expanded),expanded,!chosen.length),
            cxBtn('清空',()=>{setExpanded(false);void run('skillHint',{clear:true})},false,!chosen.length||busy)),
          cxNote(!sid?'请先打开会话再推荐技能。':data?.notice||'只发送一次简短提示。AI 按需读取正文，仍可使用其他技能。'),
          expanded&&data?.hint?h('pre',{className:'umem-hint-preview'},data.hint):null),
        h('div',{className:'umem-line umem-searchrow'},
          cxInput('搜索技能、用途或来源',query,setQuery,{type:'search',style:{flex:1,minWidth:128}}),
          cxSelect('显示',filter,[['all','全部 '+(data?.items.length??'')],['star','收藏'],['chosen','已推荐']],setFilter)),
        data?.local?h('details',{className:'umem-sources'},
          h('summary',null,'管理自定义来源 · '+data.roots.length),
          cxNote('仅检查你添加的 SKILL.md 或目录及其直接子目录。绑定后宿主可以发现这些技能，解绑保留源文件。'),
          cxRow(cxInput('文件或目录的绝对路径',path,setPath,{style:{flex:1,minWidth:120}}),
            cxBtn('添加来源',()=>{if(window.confirm('允许读取所选来源，并在本地会话注册合规技能？\n'+path))void run('skillRootAdd',{path,confirm:true})},false,busy||!path.trim()||!data.registered)),
          !data.registered?cxNote('宿主暂不支持来源注册'):null,
          data.roots.map(root=>h('div',{key:root.id,className:'umem-subform'},
            cxRow(h('code',{style:{flex:1,overflowWrap:'anywhere'}},root.path+(root.single?'/SKILL.md':'')),
              cxBtn('解绑',()=>{if(window.confirm('停止从该来源加载，保留文件？'))void run('skillRootRemove',{id:root.id})},false,busy||!!editor)),
            root.issues.length?cxNote(root.issues.join(' · ')):null,
            data.managed.filter(i=>i.root===root.id).map(i=>h('div',{key:i.id,className:'umem-line'},
              h('strong',null,i.name),cxNote(i.active?'已注册':i.enabled?'同名来源优先或不可用':'已停用'),
              cxBtn(i.enabled?'停用':'启用',()=>run('skillToggle',{id:i.id,enabled:!i.enabled}),false,busy),
              cxBtn('编辑',()=>run('skillOpen',{id:i.id}),false,busy||!!editor))))),
          editor?h('div',{className:'umem-subform'},
            h('textarea',{className:'umem-field',style:{width:'100%',maxWidth:'100%',height:210},value:editor.text,'aria-label':'技能源文件',onChange:e=>setEditor({...editor,text:e.target.value})}),
            cxRow(cxBtn('保存源文件',()=>run('skillSave',editor),true,busy),cxBtn('取消',()=>setEditor(null)))):null):cxNote(data?'当前为远程会话，本机来源不参与。':''),
        !groups.size?cxNote(busy?'读取目录中…':data?'没有符合条件的技能。':''):null,
        [...groups.entries()].map(([name,list])=>h('section',{key:name},
          h('div',{className:'umem-group-label'},name+' · '+list.length),
          list.map(i=>{
            const picked=chosen.includes(i.identity);
            return h('div',{key:i.identity,className:'umem-skill','data-picked':picked?'1':'0'},
              cxBtn(i.star?'★':'☆',()=>run('skillStar',{identity:i.identity}),i.star,busy||!data.local,{'aria-label':(i.star?'取消收藏 ':'收藏 ')+i.name}),
              h('div',{style:{flex:1,minWidth:0}},h('strong',null,i.name),cxNote(i.description||i.whenToUse||i.provider),
                h('small',null,i.provider,!i.userInvocable?' · 不支持用户直接调用':'')),
              cxBtn(picked?'取消推荐':!i.modelInvocable?'仅供查看':'推荐',()=>hint(i),picked,busy||!sid||!i.modelInvocable,{'aria-pressed':picked}));
          }))));
    }

    // The right-sidebar tab is a direct port of dsh-skill-pin's「技能提示」panel:
    // it lists `~/.dsh/skills/*/SKILL.md`, lets the user edit each skill's short
    // labels (written back to the file's `label:` line), and marks skills as
    // 「本轮可用」. A mark produces exactly one short hint on the next user turn.
    function SkillPinPanel() {
      const [state, setState] = useState({ status: 'loading', skills: [], roots: [] });
      const [pinned, setPinned] = useState([]);
      const [message, setMessage] = useState(null);
      const [editing, setEditing] = useState('');
      const [draft, setDraft] = useState('');

      const load = useCallback(async () => {
        setState({ status: 'loading', skills: [], roots: [] });
        try {
          const data = await request('skillPinList');
          setState({ status: 'ready', skills: data.skills || [], roots: data.roots || [] });
          setPinned(data.pinned || []);
        } catch (error) {
          setState({ status: 'error', skills: [], roots: [] });
          setMessage({ kind: 'err', text: '读取失败：' + String((error && error.message) || error) });
        }
      }, []);

      useEffect(() => {
        void load();
      }, [load]);

      const toggle = useCallback(async (name) => {
        const on = pinned.indexOf(name) < 0;
        try {
          const data = await request('skillPinSet', { skill: name, on: on });
          setPinned(data.pinned || []);
          setMessage(
            on
              ? { kind: 'ok', text: '已标记「' + name + '」：下一轮我会收到提示（用不用由我判断）。' }
              : { kind: 'ok', text: '已取消「' + name + '」。' },
          );
        } catch (error) {
          setMessage({ kind: 'err', text: '设置失败：' + String((error && error.message) || error) });
        }
      }, [pinned]);

      const saveLabels = useCallback(async (name) => {
        const labels = draft
          .split(/[,，、;；|]/)
          .map(function (part) {
            return part.trim();
          })
          .filter(function (part) {
            return part !== '';
          });
        try {
          const data = await request('skillPinSetLabels', { skill: name, labels: labels });
          setEditing('');
          setMessage({ kind: 'ok', text: '标签已写回 SKILL.md（' + (data.wrote || '') + '）。' });
          await load();
        } catch (error) {
          setMessage({ kind: 'err', text: '标签保存失败：' + String((error && error.message) || error) });
        }
      }, [draft, load]);

      // This tab renders without the main memory panel, so it has to carry its
      // own copy of the stylesheet (the main panel only injects CSS when open).
      const style = h('style', { key: 'umem-style' }, CSS);

      if (state.status === 'loading') {
        return h('div', { className: 'umem-spin-root' }, style, h('div', { className: 'umem-spin-empty' }, '正在读取技能…'));
      }

      return h(
        'div',
        { className: 'umem-spin-root' },
        style,
        h(
          'div',
          { className: 'umem-spin-head' },
          h('div', { className: 'umem-spin-title' }, '技能提示'),
          h(
            'div',
            { className: 'umem-spin-sub' },
            '标记后，下一轮我会收到一条提示：这些技能可能相关。',
            h('br'),
            '用不用由我判断——这是提示，不是命令。',
          ),
        ),
        h(
          'div',
          { className: 'umem-spin-body' },
          state.skills.length === 0
            ? h(
                'div',
                { className: 'umem-spin-empty' },
                '这个目录里还没有技能：',
                h('br'),
                h('code', null, state.roots[0] || ''),
              )
            : state.skills.map(function (skill) {
                const on = pinned.indexOf(skill.name) >= 0;
                const labels = Array.isArray(skill.labels) ? skill.labels : [];
                if (editing === skill.dir) {
                  return h(
                    'div',
                    { key: skill.dir, className: 'umem-spin-item' },
                    h('input', {
                      className: 'umem-spin-input',
                      value: draft,
                      autoFocus: true,
                      placeholder: '标签，逗号分隔；留空则清除',
                      onChange: function (event) {
                        setDraft(event.target.value);
                      },
                      onKeyDown: function (event) {
                        if (event.key === 'Enter') void saveLabels(skill.name);
                        else if (event.key === 'Escape') setEditing('');
                      },
                    }),
                    h(
                      'button',
                      {
                        className: 'umem-spin-btn',
                        'data-on': '1',
                        onClick: function () {
                          void saveLabels(skill.name);
                        },
                      },
                      '保存',
                    ),
                    h(
                      'button',
                      {
                        className: 'umem-spin-btn',
                        onClick: function () {
                          setEditing('');
                        },
                      },
                      '取消',
                    ),
                  );
                }
                return h(
                  'div',
                  {
                    key: skill.dir,
                    className: 'umem-spin-item',
                    'data-on': on ? '1' : '0',
                    title: skill.description || '',
                  },
                  h(
                    'div',
                    { style: { flex: 1, minWidth: 0 } },
                    labels.length > 0
                      ? h(
                          'div',
                          { className: 'umem-spin-tags' },
                          labels.map(function (tag, index) {
                            return h('span', { key: String(index), className: 'umem-spin-tag' }, tag);
                          }),
                        )
                      : null,
                    h('div', { className: 'umem-spin-name' }, skill.name),
                  ),
                  h(
                    'button',
                    {
                      className: 'umem-spin-btn',
                      title: '编辑标签',
                      onClick: function () {
                        setEditing(skill.dir);
                        setDraft(labels.join(', '));
                      },
                    },
                    '✎',
                  ),
                  h(
                    'button',
                    {
                      className: 'umem-spin-btn',
                      'data-on': on ? '1' : '0',
                      onClick: function () {
                        void toggle(skill.name);
                      },
                    },
                    on ? '已标记' : '标记',
                  ),
                );
              }),
        ),
        h(
          'div',
          { className: 'umem-spin-msg', 'data-kind': message ? message.kind : '' },
          message ? message.text : '不标记时零开销。标记只注入一次，之后自动清除。',
        ),
      );
    }

    // The right-sidebar seat for the Skill 目录. The slot is session-scoped,
    // so `props.sessionId` is always the open conversation (no chip dependency).
    function SkillTabIcon(){return h('svg',{width:16,height:16,viewBox:'0 0 24 24',fill:'none','aria-hidden':true},
      h('path',{d:'M12 3l2.2 5.3 5.8.5-4.4 3.8 1.3 5.6L12 15.3 7.1 18.2l1.3-5.6L4 8.8l5.8-.5z',stroke:'currentColor',strokeWidth:1.5,strokeLinejoin:'round'}))}
    function SkillTabTitle(){return h('span',null,'技能推荐')}
    function SkillTab(){return h(SkillPinPanel)}


    const CHIP_STYLE = [
      '.umem-pick{display:inline-flex;align-items:center;gap:6px;height:30px;max-width:200px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1,#d9dfea);border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-bg-base,#fff) 92%,var(--dsw-alias-label-primary,#172237));color:var(--dsw-alias-label-primary,#172237);font-weight:500;font-size:12px;line-height:1.2;font-family:inherit;cursor:pointer;white-space:nowrap;transition:background .14s,border-color .14s}',
      '.umem-pick:hover,.umem-pick[aria-expanded=true]{background:var(--dsw-alias-interactive-hover,#eef2f8);border-color:var(--dsw-alias-border-l2,#bdc9db)}',
      '.umem-pick:focus-visible,.umem-pick-item:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#366bdc);outline-offset:2px}',
      '.umem-pick:disabled{opacity:.55;cursor:default}',
      '.umem-pick-icon{width:14px;height:14px;flex:none;display:grid;place-items:center;color:var(--dsw-alias-label-secondary,#546781)}',
      '.umem-pick-label{color:var(--dsw-alias-label-secondary,#546781);flex:none;font-size:12px}',
      '.umem-pick-divider{height:13px;width:1px;background:var(--dsw-alias-border-l1,#d9dfea);flex:none}',
      '.umem-pick-value{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}',
      '.umem-pick-value[data-muted=1]{color:var(--dsw-alias-label-tertiary,#77869c);font-weight:500}',
      '.umem-pick-chevron{flex:none;color:var(--dsw-alias-label-tertiary,#77869c);width:10px;height:10px;opacity:.85}',
      '.umem-pick-menu{position:fixed;z-index:2147482000;width:218px;max-width:calc(100vw - 20px);max-height:min(350px,calc(100vh - 24px));overflow:auto;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#d9dfea);border-radius:13px;padding:7px;box-shadow:0 6px 30px #0002,0 1px 3px #0001;color:var(--dsw-alias-label-primary,#172237);font-family:inherit;font-size:13px}',
      '.umem-pick-caption{font-size:11px;color:var(--dsw-alias-label-tertiary,#77869c);letter-spacing:.04em;padding:5px 9px 7px;text-align:left}',
      '.umem-pick-item{width:100%;border:0;background:transparent;color:var(--dsw-alias-label-primary,#172237);display:flex;gap:9px;align-items:center;justify-content:space-between;text-align:left;padding:9px;border-radius:8px;font-family:inherit;font-size:13px;line-height:1.35;cursor:pointer}',
      '.umem-pick-item:hover{background:var(--dsw-alias-interactive-hover,#edf1f7)}',
      '.umem-pick-item[aria-selected=true]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4779ee) 11%,var(--dsw-alias-bg-base,#fff));font-weight:600}',
      '.umem-pick-item span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.umem-pick-item-note{font-size:11px;color:var(--dsw-alias-label-tertiary,#77869c);white-space:nowrap;flex:none;font-weight:400}',
      '.umem-pick-check{width:15px;height:15px;flex:none;color:var(--dsw-alias-label-primary,#172237)}',
      '.umem-pick-sep{height:1px;background:var(--dsw-alias-border-l1,#d9dfea);margin:5px 3px}',
      '.umem-pick-item[data-hide=1]{color:var(--dsw-alias-label-secondary,#546781)}',
      '.umem-pick-toast{position:fixed;top:16px;right:18px;max-width:calc(100vw - 36px);padding:9px 13px;border-radius:9px;z-index:2147482100;pointer-events:none;display:flex;align-items:center;gap:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#172237);border:1px solid var(--dsw-alias-border-l1,#d9dfea);box-shadow:0 3px 14px #0002;font-weight:500;font-size:12px;line-height:1.45;font-family:inherit}',
      '@media (prefers-reduced-motion:reduce){.umem-pick{transition:none}}'
    ].join('\n');
    function pickIcon(kind) {
      const d=kind==='workflow'?'M5 4h7v5H5z M8.5 9v3m-5 0h10 M3 12v4h4v-4m5 0v4h4v-4':kind==='device'?'M3 4h14v10H3z M1 16h18 M8 14l-1 2m5-2 1 2':'M10 3a7 7 0 1 0 0 14a7 7 0 1 0 0-14m0 4a3 3 0 1 0 0 6a3 3 0 1 0 0-6';
      return h('svg',{viewBox:'0 0 20 20',width:14,height:14,fill:'none',stroke:'currentColor',strokeWidth:1.5,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d}));
    }
    function ModeChip(props) {
      const sid=props.sessionId||'';
      useEffect(()=>{
        if(props.kind!=='workflow'||!sid)return;
        // Keep the last session id after the conversation (and its chips) unmount
        // so the root-scoped memory panel can still recommend skills.
        bindSession(sid);
      },[sid,props.kind]);
      if(!Menu&&typeof ResizeObserver==='undefined'&&props.kind!=='device')return h(LegacyModeChip,props);
      return h(PickChip,{...props,key:sid});
    }
    function PickChip(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const kind = props.kind === 'goal' ? 'goal' : props.kind === 'device' ? 'device' : 'workflow';
      const label = kind === 'goal' ? '短期目标' : kind === 'device' ? '本机设备' : '工作流';
      const [open,setOpen]=useState(false),[data,setData]=useState(null),[busy,setBusy]=useState(false),[ui,setUiState]=useState(readUi()),[toast,setToast]=useState(''),[position,setPosition]=useState({left:10,bottom:10});
      const anchorRef=useRef(null),menuRef=useRef(null),toastTimer=useRef(null);
      useEffect(()=>{const sync=()=>setUiState(readUi());window.addEventListener('umem-ui-changed',sync);return()=>{window.removeEventListener('umem-ui-changed',sync);clearTimeout(toastTimer.current)}},[]);
      const load=useCallback(async()=>{if(!sessionId)return;try{const result=await call(kind==='device'?'deviceLoad':'modesLoad',{sessionId});if(result?.ok)setData(result)}catch{}},[sessionId,kind]);
      useEffect(()=>{void load();window.addEventListener('umem-devices',load);return()=>window.removeEventListener('umem-devices',load)},[load]);
      const place=useCallback(()=>{const a=anchorRef.current;if(!a)return;const b=a.getBoundingClientRect();setPosition({left:Math.max(10,Math.min(b.left,window.innerWidth-228)),bottom:Math.max(10,window.innerHeight-b.top+8)})},[]);
      useEffect(()=>{if(!open)return;place();const outside=e=>{if(!anchorRef.current?.contains(e.target)&&!menuRef.current?.contains(e.target))setOpen(false)};const key=e=>{if(e.key==='Escape'){setOpen(false);anchorRef.current?.focus()}if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();const opts=[...menuRef.current?.querySelectorAll('button')||[]];const pos=opts.indexOf(document.activeElement),n=e.key==='ArrowDown'?pos+1:pos-1;opts[(n+opts.length)%opts.length]?.focus()}};document.addEventListener('pointerdown',outside);document.addEventListener('keydown',key);window.addEventListener('resize',place);return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',key);window.removeEventListener('resize',place)}},[open,place]);
      const choose=async id=>{setOpen(false);if(id===HIDE_CHIP){const next=readUi();if(!next.chips.includes(kind))next.chips.push(kind);writeUi(next);setToast('已隐藏 · 多级记忆 → 设置 可重新开启');clearTimeout(toastTimer.current);toastTimer.current=setTimeout(()=>setToast(''),3400);return}if(!sessionId||busy)return;setBusy(true);try{const result=await call(kind==='device'?'sessionDevice':'sessionMode',{sessionId,kind,id});if(!result?.ok)throw Error(result?.error||'未能切换');setData(result);window.dispatchEvent(new Event(kind==='device'?'umem-session':'umem-choice'))}catch(e){setToast(e.message);clearTimeout(toastTimer.current);toastTimer.current=setTimeout(()=>setToast(''),3400)}finally{setBusy(false)}anchorRef.current?.focus()};
      const selected=data?.selected??{};
      const sessionPick=kind==='goal'?(data?.session?.goal||NONE_PICK):kind==='device'?(data?.session?.device??''):(data?.session?.workflow??'');
      const currentName=kind==='goal'?(selected.goalName||''):kind==='device'?(selected.deviceName||''):(selected.workflowName||'');
      const shown=kind==='goal'?currentName||(selected.goalDone?'已完成':'无'):kind==='device'?(sessionPick===AUTO_PICK?'自动':sessionPick===NONE_PICK?'关闭':currentName||'默认'):(data?.autoWorkflow||sessionPick===AUTO_PICK?'自动':sessionPick===NONE_PICK?'关闭':currentName||'默认');
      const items=[];
      if(kind==='workflow'){items.push({id:'',label:'默认',note:data?.workflows?.find(d=>d.id===data.defaultWorkflow)?.name||'',title:'跟随设置中的默认工作流；没有默认时不注入'});items.push({id:NONE_PICK,label:'关闭',title:'仅本会话显式关闭工作流'});items.push({id:AUTO_PICK,label:'自动',title:'只注入可选工作流菜单，AI需要时按需读取'});}
      else if(kind==='goal')items.push({id:NONE_PICK,label:'无',title:'本会话不添加短期目标'});
      else{items.push({id:'',label:'默认',note:data?.defaultDevice===AUTO_PICK?'自动':data?.devices?.find(d=>d.id===data.defaultDevice)?.name,title:'跟随设备设置的默认模式'});items.push({id:AUTO_PICK,label:'自动',title:'识别当前实际执行设备'});items.push({id:NONE_PICK,label:'关闭',title:'本会话不注入设备环境'});}
      for(const item of (kind==='goal'?data?.goals??[]:kind==='device'?data?.devices??[]:data?.workflows??[])){if(kind==='goal'&&item.status==='done')continue;items.push({id:item.id,label:item.name,title:item.name,group:'custom'});}
      const notice=toast?renderOverlay(h('div',{className:'umem-pick-toast',role:'status'},h('span',{'aria-hidden':true},'✓'),toast)):null;
      if(ui.chips.includes(kind))return notice;
      const anchor=h('button',{ref:anchorRef,type:'button',className:'umem-pick',title:label+'：'+shown,'aria-label':label+'：'+shown,'aria-haspopup':'listbox','aria-expanded':open,disabled:!sessionId||busy,onClick:()=>{place();void load();setOpen(v=>!v)}},h('span',{className:'umem-pick-icon'},pickIcon(kind)),h('span',{className:'umem-pick-label'},label),h('span',{className:'umem-pick-divider'}),h('span',{className:'umem-pick-value','data-muted':shown==='关闭'||shown==='无'?'1':'0'},shown),h('svg',{className:'umem-pick-chevron',viewBox:'0 0 12 12',fill:'none',stroke:'currentColor',strokeWidth:1.4},h('path',{d:'m3 4.4 3 3 3-3'})));
      const opt=(item,i)=>h(React.Fragment,{key:kind+item.id},i>0&&item.group==='custom'&&items[i-1]?.group!=='custom'?h('div',{className:'umem-pick-sep'}):null,h('button',{type:'button',className:'umem-pick-item',role:'option','aria-selected':sessionPick===item.id,title:item.title,'aria-label':item.label,onClick:()=>void choose(item.id)},h('span',null,item.label),sessionPick===item.id?h('svg',{className:'umem-pick-check',viewBox:'0 0 16 16',fill:'none',stroke:'currentColor',strokeWidth:1.7},h('path',{d:'m3 8 3 3 7-7',strokeLinecap:'round',strokeLinejoin:'round'})):item.note?h('span',{className:'umem-pick-item-note'},item.note):null));
      const menu=open?renderOverlay(h('div',{ref:menuRef,className:'umem-pick-menu',style:position,role:'listbox','aria-label':label},h('div',{className:'umem-pick-caption'},label),items.map(opt),h('div',{className:'umem-pick-sep'}),h('button',{type:'button',className:'umem-pick-item','data-hide':'1',title:'只隐藏按钮，不改变已选配置',onClick:()=>void choose(HIDE_CHIP)},h('span',null,'隐藏'),h('span',{className:'umem-pick-item-note'},'设置中恢复')))):null;
      return h(React.Fragment,null,anchor,menu,notice);
    }
    function LegacyModeChip(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const kind = props.kind === 'goal' ? 'goal' : 'workflow';
      const label = kind === 'goal' ? '短期目标' : '工作流';
      const [open, setOpen] = useState(false);
      const [data, setData] = useState(null);
      const [busy, setBusy] = useState(false);
      // 这个 chip 自己的显隐存在面板偏好里；面板设置里改完会派发事件，这里跟着重读。
      const [ui, setUiState] = useState(readUi());
      useEffect(() => {
        const sync = () => setUiState(readUi());
        window.addEventListener('umem-ui-changed', sync);
        return () => window.removeEventListener('umem-ui-changed', sync);
      }, []);

      const load = useCallback(async () => {
        if (sessionId === '') return;
        try {
          const result = await call('modesLoad', { sessionId: sessionId });
          if (result?.ok) setData(result);
        } catch (error) {
          /* the chip is optional: stay on the label */
        }
      }, [sessionId]);

      useEffect(() => {
        void load();
      }, [load]);

      const choose = async (id) => {
        setOpen(false);
        if (id === HIDE_CHIP) {
          const next = readUi();
          if (next.chips.indexOf(kind) < 0) next.chips.push(kind);
          writeUi(next);
          return;
        }
        if (sessionId === '' || busy) return;
        setBusy(true);
        try {
          const result = await call('sessionMode', { sessionId: sessionId, kind: kind, id: id });
          if (result?.ok) setData(result);
        } catch (error) {
          /* leave the previous choice in place */
        } finally {
          setBusy(false);
        }
      };

      if (ui.chips.indexOf(kind) >= 0) return null;

      const selected = data?.selected ?? {};
      const currentName = kind === 'goal' ? selected.goalName ?? '' : selected.workflowName ?? '';
      const autoPick = kind === 'workflow' && data?.autoWorkflow === true;
      // "跟随默认" is shown as the default's own name, because that is what the
      // model will actually receive; an explicit none reads as "不用".
      const shown = autoPick
        ? '自动'
        : currentName !== ''
          ? kind === 'goal' && selected.goalDone
            ? currentName + '（已完成）'
            : currentName
          : kind === 'workflow'
            ? '不用'
            : '不选';

      const items = [];
      if (kind === 'workflow') {
        items.push({ id: '', label: data?.defaultWorkflow ? '跟随默认' : '不用（没有默认）' });
        items.push({ id: NONE_PICK, label: '不用（本次显式关闭）' });
        items.push({ id: AUTO_PICK, label: '自动（只看得到菜单，需要时我自己读）' });
      } else {
        items.push({ id: NONE_PICK, label: '不选（不加目标）' });
      }
      for (const item of kind === 'goal' ? data?.goals ?? [] : data?.workflows ?? []) {
        // 已完成的目标不进 chip：它们留在面板「已完成」里，可随时恢复。
        if (kind === 'goal' && item.status === 'done') continue;
        items.push({ id: item.id, label: item.name });
      }
      items.push({ id: HIDE_CHIP, label: '隐藏这个按钮（面板设置里可以再打开）' });

      const anchor = h(
        'button',
        {
          type: 'button',
          className: 'umem-chip',
          'data-on': currentName !== '' ? '1' : '0',
          title: kind === 'goal' ? '这个会话的短期目标' : '这个会话的工作流',
          disabled: sessionId === '' || busy,
          onClick: () => {
            if (Menu !== null) setOpen((value) => !value);
          },
        },
        h('span', { className: 'umem-chip-dot' }),
        h('span', { className: 'umem-chip-kind' }, label),
        h('span', { className: 'umem-chip-name' }, shown),
      );

      // Fallback without the primitive: a native select does the same job with
      // worse looks, and it is better than a button that opens nothing.
      if (Menu === null) {
        return h(
          'select',
          {
            className: 'umem-chip-select',
            title: label,
            value: kind === 'goal' ? (data?.session?.goal ?? '') : (data?.session?.workflow ?? ''),
            disabled: sessionId === '' || busy,
            onChange: (event) => {
              void choose(event.target.value);
            },
          },
          items.map((item) => h('option', { key: `chip-${kind}-${item.id}`, value: item.id }, `${label}：${item.label}`)),
        );
      }

      return h(Menu, {
        open: open,
        onClose: () => setOpen(false),
        items: items,
        selectedId: kind === 'goal' ? (data?.session?.goal ?? '') : (data?.session?.workflow ?? ''),
        onSelect: (id) => {
          void choose(id);
        },
        align: 'start',
        side: 'top',
        portal: true,
        anchor: anchor,
      });
    }

    // 记忆海。浏览只在本地绘制，明确保存才提交。参考 asdfd3/3d-memory-sea 的观感
    // （MIT），但这里是 Canvas 2D 手写投影，没有第三方依赖。
    const SEA_FILES = [
      { file: 'rules-must.md', label: '必须遵守', color: '#6fa8ff' },
      { file: 'agent.md', label: '行为设定', color: '#ff9ecb' },
      { file: 'profile.md', label: '用户画像', color: '#6fe3d2' },
      { file: 'rules-should.md', label: '可选遵守', color: '#ffc46b' },
      { file: 'log.md', label: '变更日志', color: '#b79cff' },
    ];
    const SEA_TEMP = { file: '__temp__', label: '临时记忆', color: '#ffe08a' };
    // 工作流与短期目标也摊进来：一个步骤一颗点，点开能看到那一步的正文。
    // 颜色压得比记忆暗一档，免得整片海五颜六色。
    const SEA_WORKFLOW = { file: '__workflow__', label: '工作流', color: '#7fb3c8' };
    const SEA_GOAL = { file: '__goal__', label: '目标', color: '#a99bd0' };
    const SEA_SKILL = { file: '__skill__', label: '技能', color: '#d8b26a' };
    const SEA_MAX_POINTS = 1500;
    const SEA_MAX_EDGES = 2400;

    function seaHash(text) {
      let x = 2166136261;
      for (let i = 0; i < text.length; i++) {
        x ^= text.charCodeAt(i);
        x = Math.imul(x, 16777619);
      }
      return (x >>> 0) / 4294967296;
    }

    // 中文按 bigram 切、英文按整词（≥3 字母）切。这样「五项全绿」与「全绿」
    // 能连上；「今天」「可以」这类哪个文件都有的词，会因为出现次数超过
    // seaEdges 里的 40 次上限而被排除，不会把整片海连成一团。
    function seaTokens(text) {
      const out = new Set();
      const parts = String(text || '').toLowerCase().split(/[^0-9a-z\u4e00-\u9fff]+/);
      for (const part of parts) {
        if (!part) continue;
        if (/^[0-9a-z]+$/.test(part)) {
          if (part.length >= 3) out.add(part);
          continue;
        }
        if (part.length === 1) out.add(part);
        for (let i = 0; i + 1 < part.length; i++) out.add(part.slice(i, i + 2));
      }
      return out;
    }

    function seaText(raw) {
      return String(raw == null ? '' : raw).replace(/^\s*[-*+]\s+/, '').trim();
    }

    // 详情文件里的 `## 步骤号 标题` 一节 = 工作流的一颗点。`next:` 不是正文，
    // 而是「下一步去哪」——留着，星海用它把同一条工作流的点串成链。
    // 没写 `next:` 的步骤按面板里的默认单链接下一节。
    function seaSteps(text) {
      const steps = [];
      let current = null;
      String(text || '')
        .split(/\r?\n/)
        .forEach(function (line) {
          const head = /^##\s+(\S+)\s*(.*)$/.exec(line);
          if (head) {
            if (current) steps.push(current);
            current = { id: head[1], title: head[2].trim(), body: [], next: null };
            return;
          }
          if (!current) return;
          const trimmed = line.trim();
          const link = /^next\s*[:：]\s*(.*)$/i.exec(trimmed);
          if (link) {
            current.next = stepTargets(link[1])
              .map(function (target) {
                return target.id;
              })
              .filter(function (id) {
                return id !== '' && GRAPH_END.indexOf(id) < 0;
              });
            return;
          }
          if (trimmed === '' || /^gate\s*[:：]/i.test(trimmed)) return;
          current.body.push(trimmed);
        });
      if (current) steps.push(current);
      steps.forEach(function (step, index) {
        if (step.next === null) step.next = steps[index + 1] ? [steps[index + 1].id] : [];
      });
      return steps;
    }

    function buildSeaPoints(docs, temps, flows, goals, skills) {
      const points = [];
      const centers = [
        { x: -300, y: -82, z: -80 }, { x: 282, y: -96, z: 35 },
        { x: -48, y: 12, z: -100 }, { x: -265, y: 126, z: 45 },
        { x: 252, y: 126, z: -48 },
      ];
      const offsets = new Map();
      const add = function (meta, center, id, raw, where, kind, chain, source) {
        const text = seaText(raw);
        if (text === '') return;
        // 黄金角分布使同类条目起始时容易点中。独立的深度让旋转仍能展开。
        const n = offsets.get(center) || 0;
        offsets.set(center, n + 1);
        const phi = n * 2.399963 + seaHash(meta.file) * Math.PI * 2;
        const radius = n < 14 ? 25 * Math.sqrt(n) : 98 * Math.sqrt(seaHash('r:' + id.split('').reverse().join('')));
        const depth = (seaHash('depth:' + id.split('').reverse().join('')) - 0.5) * 128;
        points.push({
          id: id,
          text: text,
          source: source,
          tokens: seaTokens(text),
          color: meta.color,
          label: meta.label,
          where: where,
          kind: kind || 'memory',
          chain: Array.isArray(chain) ? chain : [],
          weight: Math.max(0.5, Math.min(1.6, 0.4 + text.length / 220)),
          x: center.x + Math.cos(phi) * radius * 1.22,
          y: center.y + Math.sin(phi) * radius * 0.75,
          z: center.z + depth,
        });
      };
      SEA_FILES.forEach(function (meta, index) {
        const doc = docs && docs[meta.file];
        if (!doc) return;
        const where = doc.title || meta.label;
        let k = 0;
        (doc.preamble || []).forEach(function (entry) {
          add(meta, centers[index], meta.file + '#p' + k, entry && entry.text, where, 'memory', null, {file:meta.file,index:k,raw:entry && entry.text});
          k += 1;
        });
        (doc.groups || []).forEach(function (group, gi) {
          const name = group && typeof group.name === 'string' && group.name ? group.name : '';
          (group.entries || []).forEach(function (entry) {
            add(meta, centers[index], meta.file + '#' + gi + '#' + k, entry && entry.text, name || where, 'memory', null, {file:meta.file,index:k,raw:entry && entry.text});
            k += 1;
          });
        });
      });
      // 临时记忆是「此刻的活跃工作集」，单独一小团放在中间偏上，不混进长期记忆。
      const tempCenter = { x: 130, y: 18, z: 80 };
      (temps || []).forEach(function (item, k) {
        add(SEA_TEMP, tempCenter, 'tmp#' + (item.id || k), (item.title || '') + '\n' + (item.body || ''), '临时记忆', 'temp', null, {temp:item});
      });
      // 工作流：每条工作流一个簇心，摆在上半圈；每个步骤是簇内一颗点。
      // 还没拆出详情（没有 file）的工作流，就把整段正文当成一颗点。
      const flowList = Array.isArray(flows) ? flows : [];
      flowList.forEach(function (flow, fi) {
        if (!flow) return;
        const angle = (fi / Math.max(1, flowList.length)) * Math.PI * 2 + 0.9;
        const center = { x: 100 + Math.cos(angle) * 58, y: -159 + Math.sin(angle) * 36, z: Math.sin(angle) * 82 };
        const steps = Array.isArray(flow.steps) ? flow.steps : [];
        if (steps.length === 0) {
          add(SEA_WORKFLOW, center, 'wf#' + fi, String(flow.name || '') + '\n' + String(flow.body || ''), flow.name || '工作流', 'flow');
          return;
        }
        // 步骤 id 先建索引，下一步的 `next:` 才能翻成同一条工作流里的点 id。
        const byId = {};
        steps.forEach(function (step, si) {
          byId[step.id] = si;
        });
        steps.forEach(function (step, si) {
          const chain = [];
          (step.next || []).forEach(function (targetId) {
            const ti = byId[targetId];
            if (ti !== undefined && ti !== si) chain.push('wf#' + fi + '#' + ti);
          });
          add(
            SEA_WORKFLOW,
            center,
            'wf#' + fi + '#' + si,
            String(step.id || '') + ' ' + String(step.title || '') + '\n' + (step.body || []).join('\n'),
            flow.name || '工作流',
            'flow',
            chain,
          );
        });
      });
      // 短期目标贴在下方一小团：它们是「接下来要做的」，和记忆分开摆。
      const goalCenter = { x: 5, y: 192, z: 42 };
      (Array.isArray(goals) ? goals : []).forEach(function (goal, gi) {
        if (!goal) return;
        add(SEA_GOAL, goalCenter, 'goal#' + gi, String(goal.name || '') + (goal.body ? '\n' + goal.body : ''), '短期目标', 'goal');
      });
      // 技能：宿主暴露的能力目录。单独摆一小团，不参与关键词连边——技能描述
      // 天然和一堆记忆共享词，连起来会把整片海糊住。
      const skillList = Array.isArray(skills) ? skills : [];
      const skillCenter = { x: -85, y: -178, z: 30 };
      skillList.forEach(function (skill, si) {
        if (!skill) return;
        add(
          SEA_SKILL,
          skillCenter,
          'skill#' + si,
          String(skill.name || '') + (skill.description ? '\n' + skill.description : ''),
          '技能',
          'skill',
        );
      });
      if (points.length > SEA_MAX_POINTS) points.length = SEA_MAX_POINTS;
      return points;
    }

    // 两个点共享的关键词越多越强，再用各自的词数归一化，避免长条目天然占优。
    // 每条边两个端点各计一次配额（5 条），海面不会出现一个巨大的辐射中心。
    function seaEdges(points) {
      const byToken = new Map();
      points.forEach(function (point, index) {
        point.tokens.forEach(function (token) {
          let list = byToken.get(token);
          if (!list) {
            list = [];
            byToken.set(token, list);
          }
          list.push(index);
        });
      });
      const shared = new Map();
      byToken.forEach(function (list) {
        if (list.length < 2 || list.length > 40) return;
        for (let a = 0; a < list.length; a++) {
          for (let b = a + 1; b < list.length; b++) {
            const i = list[a];
            const j = list[b];
            const key = i < j ? i + ':' + j : j + ':' + i;
            shared.set(key, (shared.get(key) || 0) + 1);
          }
        }
      });
      const edges = [];
      shared.forEach(function (count, key) {
        const parts = key.split(':');
        const i = Number(parts[0]);
        const j = Number(parts[1]);
        // 工作流 / 短期目标 / 技能是结构化的东西：只连自己链条上的下一步，
        // 不再按关键词跟别的记忆连——否则「上一步」和「另一条记忆」会混成一片。
        if (
          points[i].kind === 'flow' ||
          points[i].kind === 'goal' ||
          points[i].kind === 'skill' ||
          points[j].kind === 'flow' ||
          points[j].kind === 'goal' ||
          points[j].kind === 'skill'
        ) {
          return;
        }
        const size = Math.sqrt(points[i].tokens.size * points[j].tokens.size);
        const score = size > 0 ? count / size : 0;
        // 0.15 是参考项目的默认值：53 条真实记忆大约连出 17 条线，
        // 再高会显得零零散散，再低就会把「同一个文件」本身当成关系。
        if (score >= 0.15) edges.push({ i: i, j: j, score: score });
      });
      edges.sort(function (a, b) {
        return b.score - a.score;
      });
      const used = [];
      const kept = [];
      for (const edge of edges) {
        if ((used[edge.i] || 0) >= 5 || (used[edge.j] || 0) >= 5) continue;
        used[edge.i] = (used[edge.i] || 0) + 1;
        used[edge.j] = (used[edge.j] || 0) + 1;
        kept.push(edge);
        if (kept.length >= SEA_MAX_EDGES) break;
      }
      // 结构边：同一条工作流里「当前步骤 → 下一步」。它不是联想，是顺序，
      // 所以单独一种 kind，画的时候比关键词线更清楚、还带箭头。
      const indexById = new Map();
      points.forEach(function (point, index) {
        indexById.set(point.id, index);
      });
      points.forEach(function (point, index) {
        (point.chain || []).forEach(function (targetId) {
          const to = indexById.get(targetId);
          if (to === undefined || to === index) return;
          kept.push({ i: index, j: to, score: 1, kind: 'flow' });
        });
      });
      return kept;
    }

    function MemorySea(props) {
      const docs = props.docs || {};
      const flows = Array.isArray(props.workflows) ? props.workflows : [];
      const goals = Array.isArray(props.goals) ? props.goals : [];
      const [temps, setTemps] = useState([]);
      const [stepsByFlow, setStepsByFlow] = useState({});
      const [skills, setSkills] = useState([]);
      const [selected, setSelected] = useState('');
      const [draft, setDraft] = useState(null);
      const [writing, setWriting] = useState(false);
      const [notice, setNotice] = useState('');
      const draftRef = useRef(null);
      draftRef.current = draft;
      function cancelPoint() {
        if (writing) return;
        if (draft && (draft.body !== draft.original || draft.title !== draft.originalTitle) && notice !== '再次点取消放弃修改。') {
          setNotice('再次点取消放弃修改。'); return;
        }
        setDraft(null); setNotice('');
      }
      async function submitPoint() {
        if (!draft || writing) return;
        setWriting(true); setNotice('');
        try {
          const items = await props.onSavePoint(draft.source,draft);
          if (items) setTemps(items);
          setDraft(null); setNotice('已保存');
        } catch(error) {
          setNotice(String(error && error.message || '保存失败，草稿已保留。'));
        } finally { setWriting(false); }
      }
      function pointEditor(point) {
        if (!point.source) return null;
        const temp = point.source.temp;
        const field = (type,key,label) => h(type,{className:'umem-seadraft', 'aria-label':label,
          value:draft[key], disabled:writing, spellCheck:false, autoFocus:key==='body',
          onChange:e=>{setDraft(Object.assign({},draft,{[key]:e.target.value}));setNotice('');}});
        return h('div',null,
          draft && temp ? field('input','title','临时记忆标题') : null,
          draft ? field('textarea','body','记忆正文') : null,
          h('div',{className:'umem-seaactions'},
            draft ? h('button',{type:'button',disabled:writing || !draft.body.trim() || (temp && !draft.title.trim()) ||
                (draft.body === draft.original && draft.title === draft.originalTitle),onClick:submitPoint},writing?'保存中…':'保存记忆') :
            h('button',{type:'button',onClick:()=>{
              const title = temp ? temp.title : '', body = temp ? temp.body : point.text;
              setNotice('');setDraft({source:point.source,body,title,original:body,originalTitle:title});
            }},'编辑记忆'),
            draft ? h('button',{type:'button',disabled:writing,onClick:cancelPoint},'取消') : null),
          notice && h('div',{className:'umem-seanotice',role:draft?'alert':'status'},notice));
      }


      const [hidden, setHidden] = useState({});
      const [noCanvas, setNoCanvas] = useState(false);
      const wrapRef = useRef(null);
      const canvasRef = useRef(null);
      const rotRef = useRef({ yaw: 0, pitch: 0 });
      const zoomRef = useRef(1);
      const originRef = useRef({ x: 0, y: 0 });
      // 画布平移：滚轮以鼠标位置为中心缩放时要靠它补偿，右键拖动也直接改它。
      const panRef = useRef({ x: 0, y: 0 });
      const dragRef = useRef(null);
      const screenRef = useRef([]);
      const deadRef = useRef(false);
      // 「工作流 / 目标」的显隐由面板设置决定（整个面板共用），图例点它们时
      // 写回设置而不是本地状态；其余五片记忆的显隐只在这个浮层里有效。
      const hiddenLabels = Array.isArray(props.hiddenLabels) ? props.hiddenLabels : [];
      const hiddenRef = useRef(null);
      hiddenRef.current = { local: hidden, labels: hiddenLabels };
      const isHiddenLabel = function (label) {
        return hidden[label] === true || hiddenLabels.indexOf(label) >= 0;
      };

      const points = useMemo(function () {
        const withSteps = flows.map(function (flow) {
          if (!flow) return flow;
          const steps = stepsByFlow[flow.id];
          return steps ? Object.assign({}, flow, { steps: steps }) : flow;
        });
        return buildSeaPoints(docs, temps, withSteps, goals, skills);
      }, [docs, temps, flows, stepsByFlow, goals, skills]);
      const edges = useMemo(function () {
        return seaEdges(points);
      }, [points]);

      useEffect(function () {
        let alive = true;
        call('tempLoad')
          .then(function (data) {
            if (!alive || !data || data.ok !== true) return;
            const items = (data.items || []).filter(function (item) {
              return item && item.status === 'open';
            });
            setTemps(items);
          })
          .catch(function () {
            // 没有临时记忆（或宿主旧版没有这个接口）不影响看长期记忆。
          });
        return function () {
          alive = false;
        };
      }, []);

      // 技能目录来自宿主，和记忆文件无关；拿不到就不画这一簇。
      useEffect(function () {
        let alive = true;
        call('skills')
          .then(function (data) {
            if (!alive || !data || data.ok !== true) return;
            setSkills((data.items || []).filter(function (item) {
              return item && item.name;
            }));
          })
          .catch(function () {
            // 宿主旧版没有这个接口，或者 skills 服务不可用：安静跳过。
          });
        return function () {
          alive = false;
        };
      }, []);

      // 有详情文件的工作流，按需把步骤正文读回来；读不到就退回「整条工作流一颗点」。
      useEffect(function () {
        let alive = true;
        const pending = flows.filter(function (flow) {
          return flow && flow.file;
        });
        if (pending.length === 0) {
          setStepsByFlow({});
          return function () {
            alive = false;
          };
        }
        Promise.all(
          pending.map(function (flow) {
            return call('modeDetail', { id: flow.id })
              .then(function (data) {
                return [flow.id, data && data.ok === true ? seaSteps(data.text) : []];
              })
              .catch(function () {
                return [flow.id, []];
              });
          }),
        ).then(function (pairs) {
          if (!alive) return;
          const next = {};
          pairs.forEach(function (pair) {
            next[pair[0]] = pair[1];
          });
          setStepsByFlow(next);
        });
        return function () {
          alive = false;
        };
      }, [flows]);

      const draw = useCallback(function () {
        const canvas = canvasRef.current;
        if (!canvas || deadRef.current) return;
        let ctx = null;
        try {
          ctx = canvas.getContext('2d');
        } catch (error) {
          ctx = null;
        }
        if (!ctx) {
          deadRef.current = true;
          setNoCanvas(true);
          return;
        }
        const dpr = window.devicePixelRatio || 1;
        const width = canvas.clientWidth || 1;
        const height = canvas.clientHeight || 1;
        const pixelWidth = Math.max(1, Math.round(width * dpr));
        const pixelHeight = Math.max(1, Math.round(height * dpr));
        if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
          canvas.width = pixelWidth;
          canvas.height = pixelHeight;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        const rot = rotRef.current;
        const zoom = zoomRef.current;
        const pan = panRef.current;
        const cosYaw = Math.cos(rot.yaw);
        const sinYaw = Math.sin(rot.yaw);
        const cosPitch = Math.cos(rot.pitch);
        const sinPitch = Math.sin(rot.pitch);
        // 仅调整投影尺寸，保留滚轮倍率、光标锚点和各档切换阈值。
        // 详情展开时为卡片留出一列。绘制、点击和滚轮统一使用当前投影。
        const chartWidth = selected && width > 540 ? width - Math.min(320, width * 0.38) - 28 : width;
        const fit = Math.max(0.25, Math.min(chartWidth / 1000, (height - 175) / 550));
        const focal = 1200;
        const centerX = chartWidth / 2;
        const centerY = height / 2 + 12;
        originRef.current = { x: centerX, y: centerY };
        const hiddenNow = hiddenRef.current || { local: {}, labels: [] };
        const visible = [];
        for (const point of points) {
          if (hiddenNow.local[point.label]) continue;
          if (hiddenNow.labels.indexOf(point.label) >= 0) continue;
          const x1 = point.x * cosYaw + point.z * sinYaw;
          const z1 = -point.x * sinYaw + point.z * cosYaw;
          const y1 = point.y * cosPitch - z1 * sinPitch;
          const z2 = point.y * sinPitch + z1 * cosPitch;
          const scale = focal / Math.max(120, focal + z2);
          visible.push({
            point: point,
            x: centerX + pan.x + x1 * scale * zoom * fit,
            y: centerY + pan.y + y1 * scale * zoom * fit,
            scale: scale,
            z: z2,
          });
        }
        visible.sort(function (a, b) {
          return b.z - a.z;
        });
        const position = new Map();
        visible.forEach(function (item) {
          position.set(item.point.id, item);
        });
        screenRef.current = visible.map(function (item) {
          return { id: item.point.id, x: item.x, y: item.y };
        });

        // 缩得太小时不画散点：同一类的星先聚成一颗，旁边写分类名和数量。
        // 这样退远看是「几片记忆」，凑近才是一颗颗条目。
        const lod = zoom < 0.8 ? 'cluster' : zoom < 1.15 ? 'dot' : 'label';
        const groups = new Map();
        for (const item of visible) {
          const key = item.point.label;
          let group = groups.get(key);
          if (!group) {
            group = { label: key, color: item.point.color, x: 0, y: 0, n: 0, top: Infinity };
            groups.set(key, group);
          }
          group.x += item.x;
          group.y += item.y;
          group.n += 1;
          group.top = Math.min(group.top, item.y);
        }
        if (lod === 'cluster') {
          groups.forEach(function (group) {
            const x = group.x / group.n;
            const y = group.y / group.n;
            ctx.globalAlpha = 0.85;
            ctx.beginPath();
            ctx.arc(x, y, 7.5, 0, Math.PI * 2);
            ctx.fillStyle = group.color;
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
            ctx.fillStyle = 'rgba(232,238,255,0.8)';
            ctx.textAlign = 'center';
            ctx.fillText(group.label + ' ' + group.n, x, y - 14);
            ctx.textAlign = 'left';
          });
          screenRef.current = [];
          return;
        }

        const focus = position.has(selected);
        const related = new Set();
        // 类别底色只覆盖实际有星点的区域。标签只在概览档出现。
        if (lod === 'dot') {
          const used = [];
          groups.forEach(function (group) {
            const x = group.x / group.n;
            const y = group.y / group.n;
            const r = Math.min(150, 45 + Math.sqrt(group.n) * 22) * fit * zoom;
            const mist = ctx.createRadialGradient(x, y, 0, x, y, r);
            mist.addColorStop(0, group.color + (focus ? '0a' : '20'));
            mist.addColorStop(1, group.color + '00');
            ctx.fillStyle = mist;
            ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
            const top = group.top - 22;
            if (top < 45 || top > height - 108 || x < 54 || x > width - 54) return;
            if (top < 145 && (x < 270 || x > width - 120)) return;
            if (used.some((b) => Math.abs(b.x - x) < 95 && Math.abs(b.top - top) < 22)) return;
            if (visible.some((p) => Math.abs(p.x - x) < 47 && Math.abs(p.y - top) < 13)) return;
            used.push({ x, top });
            ctx.font = '500 13px system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.fillStyle = group.color;
            ctx.globalAlpha = focus ? 0.6 : 0.94;
            ctx.fillText(group.label, x, top + 4);
            ctx.textAlign = 'left';
            ctx.globalAlpha = 1;
          });
        }
        for (const edge of edges) {
          const from = position.get(points[edge.i].id);
          const to = position.get(points[edge.j].id);
          if (!from || !to) continue;
          const active = points[edge.i].id === selected || points[edge.j].id === selected;
          if (active) {
            related.add(from.point.id);
            related.add(to.point.id);
          }
          const local = from.point.label === to.point.label;
          ctx.globalAlpha = focus && !active ? 0.18 : 1;
          if (edge.kind === 'flow') {
            // 「下一步」是顺序，不是联想：实一点的线 + 箭头，让人一眼看出链条走向。
            ctx.strokeStyle = active ? 'rgba(160,225,255,0.95)' : 'rgba(126,196,228,0.42)';
            ctx.lineWidth = 1.2;
          } else {
            // 关键词线只做“隐约的连接提示”，不抢星点的注意力。
            ctx.strokeStyle = active ? '#a7dfff' : local ? from.point.color : '#99b8e6';
            ctx.globalAlpha *= active ? 0.92 : local ? 0.19 + edge.score * 0.22 : 0.038 + edge.score * 0.045;
            ctx.lineWidth = active ? 1.65 : local ? 1.15 : 0.85;
          }
          ctx.beginPath();
          ctx.moveTo(from.x, from.y);
          ctx.lineTo(to.x, to.y);
          ctx.stroke();
          if (edge.kind === 'flow') {
            const angle = Math.atan2(to.y - from.y, to.x - from.x);
            const tip = 4.5;
            ctx.beginPath();
            ctx.moveTo(to.x, to.y);
            ctx.lineTo(to.x - Math.cos(angle - 0.42) * tip, to.y - Math.sin(angle - 0.42) * tip);
            ctx.moveTo(to.x, to.y);
            ctx.lineTo(to.x - Math.cos(angle + 0.42) * tip, to.y - Math.sin(angle + 0.42) * tip);
            ctx.stroke();
          }
        }
        ctx.lineWidth = 1;
        ctx.globalAlpha = 1;

        for (const item of visible) {
          const point = item.point;
          // 统一的小点：大小不再随文本长度放大，只随深度轻微变化。
          const radius = Math.max(1.2, (3.5 + (item.scale - 1) * 7) * Math.sqrt(zoom));
          const picked = point.id === selected;
          const dim = focus && !picked && !related.has(point.id) ? 0.32 : 1;
          const reach = radius * (picked ? 5 : 3.2);
          const halo = ctx.createRadialGradient(item.x, item.y, 0, item.x, item.y, reach);
          halo.addColorStop(0, point.color);
          halo.addColorStop(1, point.color + '00');
          ctx.globalAlpha = dim * (picked ? 0.38 : 0.17);
          ctx.fillStyle = halo;
          ctx.fillRect(item.x - reach, item.y - reach, reach * 2, reach * 2);
          ctx.globalAlpha = dim * Math.min(1, 0.5 + item.scale * 0.43);
          ctx.fillStyle = point.color;
          ctx.beginPath();
          ctx.arc(item.x, item.y, radius, 0, Math.PI * 2);
          ctx.fillStyle = point.color;
          ctx.fill();
          ctx.globalAlpha = 1;
          if (picked || related.has(point.id)) {
            ctx.beginPath();
            ctx.arc(item.x, item.y, radius * 0.53, 0, Math.PI * 2);
            ctx.fillStyle = '#fff';
            ctx.fill();
          }
          if (picked) {
            ctx.beginPath();
            ctx.arc(item.x, item.y, radius + 6, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(232,238,255,0.85)';
            ctx.lineWidth = 1.4;
            ctx.stroke();
            ctx.lineWidth = 1;
          }
        }

        // 先标选中项，再从近到远排布。挤不下的标签留到进一步放大，点仍可选。
        if (lod !== 'label') return;
        ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
        const labels = [];
        const max = Math.max(4, Math.min(48, Math.round(4 + (zoom - 1.15) * 10)));
        const order = visible.slice().reverse();
        if (focus) {
          const current = position.get(selected);
          order.splice(order.indexOf(current), 1);
          order.unshift(current);
        }
        for (const item of order) {
          const picked = item.point.id === selected;
          if (item.x < 0 || item.x > width || item.y < 0 || item.y > height) continue;
          const full = String(item.point.text || '').split('\n')[0];
          const label = full.length > max ? full.slice(0, max) + '…' : full;
          if (!label) continue;
          const w = ctx.measureText(label).width;
          const gap = 7 + 2.3 * item.scale * Math.sqrt(zoom);
          for (const x of [item.x + gap, item.x - gap - w]) {
            const y = item.y;
            if (x < 6 || x + w > width - 6 || y < 40 || y > height - 85) continue;
            if (y < 125 && (x < 260 || x + w > width - 105)) continue;
            if (labels.some((b) => Math.abs(b.y - y) < 18 && x < b.right + 6 && x + w > b.x - 6)) continue;
            labels.push({ x, y, right: x + w });
            ctx.fillStyle = picked ? '#fff' : 'rgba(220,228,248,0.88)';
            ctx.fillText(label, x, y + 4);
            break;
          }
        }
      }, [points, edges, selected, hidden, hiddenLabels]);

      const drawRef = useRef(draw);
      drawRef.current = draw;

      useEffect(function () {
        const canvas = canvasRef.current;
        if (!canvas) return undefined;
        const onDown = function (event) {
          // 左键拖动 = 旋转；右键/中键拖动 = 平移，把人想看的区域挪到中间。
          dragRef.current = {
            x: event.clientX,
            y: event.clientY,
            moved: 0,
            mode: event.button === 1 || event.button === 2 ? 'pan' : 'rotate',
          };
          if (typeof canvas.setPointerCapture === 'function') {
            try {
              canvas.setPointerCapture(event.pointerId);
            } catch (error) {
              /* 有些宿主不支持指针捕获，拖拽仍能用 */
            }
          }
          if (wrapRef.current) wrapRef.current.dataset.dragging = '1';
        };
        const onMove = function (event) {
          const drag = dragRef.current;
          if (!drag) return;
          const dx = event.clientX - drag.x;
          const dy = event.clientY - drag.y;
          drag.moved += Math.abs(dx) + Math.abs(dy);
          drag.x = event.clientX;
          drag.y = event.clientY;
          if (drag.mode === 'pan') {
            panRef.current.x += dx;
            panRef.current.y += dy;
          } else {
            // 水平方向是「抓住星空拖」：往左拖，画面跟着往左走；上下方向保持不变。
            rotRef.current.yaw -= dx * 0.008;
            rotRef.current.pitch = Math.max(-1.25, Math.min(1.25, rotRef.current.pitch + dy * 0.006));
          }
          drawRef.current();
        };
        const onUp = function (event) {
          const drag = dragRef.current;
          dragRef.current = null;
          if (wrapRef.current) wrapRef.current.dataset.dragging = '0';
          // 平移不是点击，不参与选星。
          if (!drag || drag.mode === 'pan' || drag.moved > 6) return;
          // 点中最近的星（15px 内）；点在空处就取消选择。
          let best = '';
          let bestDistance = 15 * 15;
          const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
          for (const item of screenRef.current) {
            const dx = item.x + rect.left - event.clientX;
            const dy = item.y + rect.top - event.clientY;
            const distance = dx * dx + dy * dy;
            if (distance < bestDistance) {
              bestDistance = distance;
              best = item.id;
            }
          }
          if (!draftRef.current) {setSelected(best);setNotice('');}
        };
        const onWheel = function (event) {
          event.preventDefault();
          const before = zoomRef.current;
          const after = Math.max(0.45, Math.min(4, before * Math.exp(-event.deltaY * 0.0012)));
          if (after === before) return;
          // 以鼠标所指的位置为缩放中心：先算出光标相对画布中心的位置，
          // 再把平移量补回去，缩放前后光标下那个点保持不动。
          const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
          const mx = event.clientX - rect.left - originRef.current.x;
          const my = event.clientY - rect.top - originRef.current.y;
          const k = after / before;
          panRef.current.x = k * panRef.current.x + (1 - k) * mx;
          panRef.current.y = k * panRef.current.y + (1 - k) * my;
          zoomRef.current = after;
          drawRef.current();
        };
        const onMenu = function (event) {
          event.preventDefault();
        };
        canvas.addEventListener('pointerdown', onDown);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        canvas.addEventListener('wheel', onWheel, { passive: false });
        canvas.addEventListener('contextmenu', onMenu);
        return function () {
          canvas.removeEventListener('pointerdown', onDown);
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          canvas.removeEventListener('wheel', onWheel);
          canvas.removeEventListener('contextmenu', onMenu);
        };
      }, []);

      useEffect(function () {
        const onKey = function (event) {
          if (event.key === 'Escape' && !event.isComposing) { if (draft) cancelPoint(); else props.onClose(); }
        };
        window.addEventListener('keydown', onKey);
        return function () {
          window.removeEventListener('keydown', onKey);
        };
      }, [props.onClose,draft,writing,notice]);

      useEffect(function () {
        const resize = function () {
          drawRef.current();
        };
        drawRef.current();
        window.addEventListener('resize', resize);
        return function () {
          window.removeEventListener('resize', resize);
        };
      }, []);

      // 不自动旋转：图是静止的，点才容易选中。数据、选中或显隐变化时才重画。
      useEffect(function () {
        drawRef.current();
      }, [points, edges, selected, hidden, hiddenLabels]);

      const selectedPoint = points.find(function (point) {
        return point.id === selected;
      }) || null;
      const counts = {};
      points.forEach(function (point) {
        counts[point.label] = (counts[point.label] || 0) + 1;
      });
      const legend = SEA_FILES.concat(temps.length ? [SEA_TEMP] : [])
        .concat(flows.length ? [SEA_WORKFLOW] : [])
        .concat(goals.length ? [SEA_GOAL] : [])
        .concat(skills.length ? [SEA_SKILL] : []);

      return h(
        'div',
        {
          className: 'umem-sea',
          ref: wrapRef,
          'data-points': String(points.length),
          'data-edges': String(edges.length),
          'data-flow-edges': String(edges.filter(function (edge) { return edge.kind === 'flow'; }).length),
        },
        h('canvas', { ref: canvasRef }),
        h(
          'div',
          { className: 'umem-seatop' },
          h('h2', null, lineIcon('M3 16l6-9 6 6 6-9M2 16h2m4-9h2m4 6h2m4-9h2M17 17v5m-2.5-2.5h5', 24), '记忆海'),
          h('div', { className: 'umem-seasub' }, '星图不进上下文 · 保存后写入记忆'),
          h(
            'div',
            { className: 'umem-seastats' },
            h('span', null, h('b', null, String(points.length)), ' 颗星'),
            h('span', null, h('b', null, String(edges.length)), ' 条连线'),
            h('span', null, h('b', null, String(legend.length)), ' 片记忆'),
          ),
        ),
        h('button', { className: 'umem-seaclose', disabled:!!draft, onClick: props.onClose }, '关闭'),
        h(
          'div',
          { className: 'umem-sealegend' },
          legend.map(function (meta) {
            // 「工作流 / 目标」的开关存在面板设置里（关掉后重开面板仍是关的）；
            // 其余五片只是这一场看图时的临时显隐。
            const managed = meta.file === SEA_WORKFLOW.file || meta.file === SEA_GOAL.file;
            const off = isHiddenLabel(meta.label);
            return h(
              'button',
              {
                key: 'sea-' + meta.file,
                className: 'umem-seachip', disabled:!!draft,
                'data-on': off ? '0' : '1',
                'aria-pressed': !off,
                style: { '--kind': meta.color },
                onClick: function () {
                  if (!off && selectedPoint && selectedPoint.label === meta.label) setSelected('');
                  if (managed && typeof props.onToggleLabel === 'function') {
                    props.onToggleLabel(meta.label, off);
                    return;
                  }
                  setHidden(function (prev) {
                    const next = Object.assign({}, prev);
                    if (next[meta.label]) delete next[meta.label];
                    else next[meta.label] = true;
                    return next;
                  });
                },
              },
              h('span', { className: 'umem-seadot', style: { background: meta.color } }),
              meta.label,
              h('span', { className: 'umem-seacount' }, String(counts[meta.label] || 0)),
            );
          }),
        ),
        selectedPoint
          ? h(
              'div',
              { className: 'umem-seacard', 'data-edit':draft?'1':'0', style: { '--kind': selectedPoint.color } },
              h('div', { className: 'umem-seakind' },
                selectedPoint.label,
                h('button', { type: 'button', 'aria-label': '收起详情', disabled:!!draft, onClick: () => {setSelected('');setNotice('');} }, '×')),
              selectedPoint.where && selectedPoint.where !== selectedPoint.label
                ? h('div', { className: 'umem-seawhere' }, selectedPoint.where)
                : null,
              draft ? null : h('div', { className: 'umem-seatext' }, selectedPoint.text),
              pointEditor(selectedPoint),
              draft ? null : h(
                'div',
                { className: 'umem-seameta' },
                h('span', null, edges.filter((e) => points[e.i].id === selected || points[e.j].id === selected).length + ' 条关联'),
                h('span', null, selectedPoint.tokens.size + ' 个关键词'),
              ),
            )
          : null,
        noCanvas ? h('div', { className: 'umem-seabad' }, '这个环境没有 Canvas 2D，星海画不出来。') : null,
        h('div', { className: 'umem-seahint' }, '左键旋转　右键平移　滚轮缩放　点星查看与编辑　Esc 关闭'),
      );
    }

    function Panel() {
      const [status, setStatus] = useState('loading');
      const [dir, setDir] = useState('');
      // 0.8.2：文件不再是一个大文本框，而是「组 + 条目」。`docs` 是工作副本，
      // `savedJson` 是上次落盘时的快照（比较 JSON 就够判断未保存，「放弃改动」
      // 也只需要把 docs 换回saved 的那一份）。
      const [docs, setDocs] = useState({});
      const [savedDocs, setSavedDocs] = useState({});
      const rawSnapshots = useRef({});
      const [sid,setSid]=useState(activeSession);
      const latestAuto=useRef(null);
      const [device,setDevice]=useState(null),[editing,setEditing]=useState('');
      const [approval,setApproval]=useState('manual');
      const [changing,setChanging]=useState(false);
      const snapshot=useRef({}),requestSeq=useRef(0);
      const fail=text=>setMessage({kind:'err',text});
      const hasDraft=file=>docSignature(docs[file])!==(savedDocs[file]||'');
      snapshot.current={hasDraft,editing};
      // A conversation change may refresh only clean files. A dirty draft stays bound to its original ID.
      const sync=useCallback(async target=>{
        setPreview(null);
        const seq=++requestSeq.current;
        const sessionId=activeSession;
        const editDevice=snapshot.current.hasDraft(ENV_FILE)?snapshot.current.editing:target;
        try{
          const result=await request('load',{sessionId,editDevice});
          if(seq!==requestSeq.current||sessionId!==activeSession)return;
          setApproval(result.approval||'manual');
          setDevice(result.device);
          setReport(result.injection);
          const next={},saved={};
          for(const f of result.files){
            if(!f.doc||snapshot.current.hasDraft(f.file))continue;
            next[f.file]=f.doc;saved[f.file]=docSignature(f.doc);
            rawSnapshots.current[f.file]=f.content;
            if(f.file===ENV_FILE)setEditing(result.editing||'');
          }
          setDocs(old=>({...old,...next}));
          setSavedDocs(old=>({...old,...saved}));
        }catch(err){fail(err.message)}
      },[]);
      useEffect(()=>{
        const refresh=()=>{setSid(activeSession);void sync()};
        const uiSync=()=>setUi(readUi());
        const reset=()=>setPreview(null);
        if(sid!==activeSession)refresh();
        window.addEventListener('umem-session',refresh);
        window.addEventListener('umem-choice',reset);
        window.addEventListener('umem-ui-changed',uiSync);
        return ()=>{
          window.removeEventListener('umem-session',refresh);
          window.removeEventListener('umem-choice',reset);
          window.removeEventListener('umem-ui-changed',uiSync);
        };
      },[sync]);
      const onDevice=result=>{
        window.dispatchEvent(new Event('umem-devices'));
        void sync(result.created||(!result.devices.some(d=>d.id===editing)?'':result.selected.device===device.selected.device?editing:''));
        setMessage(result.created?{kind:'ok',text:'新档案已创建，可以填写该设备的环境。'}:null);
      };
      const deviceBar=settings=>h(DeviceBar,{key:sid,info:device,editing,draft:hasDraft(ENV_FILE),sid,settings,
        onUpdate:onDevice,onPick:sync,onError:fail});
      const changeApproval=async mode=>{
        setChanging(true);
        try{
          const data=await request('setApproval',{mode});
          setApproval(data.approval);setPreview(null);
          setMessage({kind:'ok',text:'已更新审批方式。仅对之后的新提议生效。'});
        }catch(err){fail(err.message)}finally{setChanging(false)}
      };
      const approvalBar=()=>h('div',{className:'umem-context'},
        cxRow(h('strong',null,'记忆审批'),h('span',{style:{flex:1}}),
          ...[['manual','人工核查'],['auto','默认通过']].map(([mode,name])=>
            cxBtn(name,()=>changeApproval(mode),approval===mode,changing||!device,{key:mode,'aria-pressed':approval===mode}))),
        cxNote(approval==='auto'?'AI 提议通过后立即追加，不等下一轮。完全重复、设备不明或无法安全追加时留待核查。':
          '新安装默认人工核查。采纳后，在原会话下一轮通知 AI 处理。手动编辑照常保存。'));
      const undoAuto=async id=>{
        setChanging(true);
        try{
          await request('undoAuto',{id});
          await loadSuggestions();await sync(editing);
          setMessage({kind:'ok',text:'已撤回该次自动写入。'});
        }catch(err){fail(err.message)}finally{setChanging(false)}
      };


      // 宿主还跑着旧版插件时（改了 index.js 但没重启 DSH），`load` 不会带
      // `doc`，面板若默默按空文档渲染，看起来就像长期记忆被清空了。这里把
      // 原文留在 `raws` 里，并明确告诉人「文件在，是进程旧」，别让人误判。
      const [raws, setRaws] = useState({});
      const [staleHost, setStaleHost] = useState(false);
      // 上一次 render() 的结果：哪一条进了上下文、哪一条没进。失真度提示全靠它。
      const [report, setReport] = useState(null);
      // 注入预览：`null` = 收着；打开时向宿主取一次「此刻真正在用」的文本，
      // 不自己拼、不缓存，避免预览和真实注入各说各话。
      const [preview, setPreview] = useState(null);
      // 记忆海：全屏浮层。开关只存在这个面板实例里，关掉页面就没了。
      const [seaOpen, setSeaOpen] = useState(false);
      const [previewBusy, setPreviewBusy] = useState(false);
      const [ui, setUi] = useState(readUi);
      // 记忆海里「工作流 / 目标」两片的显隐。整个面板共用一个开关，不是按会话记；
      // 默认都显示。它只决定画不画，不删数据、也不影响注入。放在 Panel 这一层，
      // 因为图例和设置页两处都要写它。
      const setSeaLabel = function (label, shown) {
        const base = typeof ui === 'object' && ui !== null ? ui : {};
        const next = {
          hidden: (base.hidden || []).slice(),
          preset: base.preset || 'all',
          dot: base.dot !== false,
          seaHidden: (base.seaHidden || []).filter(function (value) {
            return value !== label;
          }),
          chips: (base.chips || []).slice(),
        };
        if (!shown) next.seaHidden.push(label);
        setUi(next);
        writeUi(next);
        setMessage(null);
      };
      // 会话输入框两个 chip 的显隐。同样只存在浏览器里：藏掉只是看不见，会话的
      // 工作流/目标还在，注入也没变；面板设置里随时能再打开。
      const setChip = function (kind, shown) {
        const base = typeof ui === 'object' && ui !== null ? ui : {};
        const chips = (base.chips || []).filter(function (value) {
          return value !== kind;
        });
        if (!shown) chips.push(kind);
        const next = {
          hidden: (base.hidden || []).slice(),
          preset: base.preset || 'all',
          dot: base.dot !== false,
          seaHidden: (base.seaHidden || []).slice(),
          chips: chips,
        };
        setUi(next);
        writeUi(next);
        setMessage(null);
      };
      // Per-file injection tier, served by the host (source of truth: memory-tiers.json).
      // '' = still loading; the selects stay disabled until the real values arrive.
      const [tiers, setTiers] = useState({});
      const [active, setActive] = useState(readActiveTab);
      const [message, setMessage] = useState(null);
      const [saving, setSaving] = useState(false);
      const [suggestions, setSuggestions] = useState([]);
      const [notes, setNotes] = useState({});
      const [busyId, setBusyId] = useState('');
      // The auto-capture switch. `null` = still loading, so the button never
      // flashes a wrong state before the first response arrives.
      const [capture, setCapture] = useState(null);
      const [captureBusy, setCaptureBusy] = useState(false);
      // 临时记忆（活跃工作集）。它不落任何 .md 文件，所以状态全在这里。
      // `tempForm.id === ''` = 表单处于「新增」；否则是在编辑那一条。
      const [temps, setTemps] = useState([]);
      const [tempPath, setTempPath] = useState('');
      const [tempEnabled, setTempEnabled] = useState(true);
      // False until the host has answered once: the tab fallback below must not
      // fire on the optimistic `true` above and fight the user for one frame.
      const [tempKnown, setTempKnown] = useState(false);
      const [tempForm, setTempForm] = useState({ id: '', kind: 'handoff', title: '', body: '' });
      const [tempBusy, setTempBusy] = useState('');
      // 工作流 / 短期目标：两套列表住在同一个 modes.json 里，面板是唯一编辑处。
      // `modeForm === null` 表示表单收着；会话里的选择不在这里改，在芯片里改。
      const [modes, setModes] = useState({ workflows: [], goals: [], defaultWorkflow: '' });
      const [modePath, setModePath] = useState('');
      const [modeForm, setModeForm] = useState(null);
      const [modeBusy, setModeBusy] = useState('');
      // 详情正文单独一个 loading 标志：打开编辑器时先把它拉回来，拉的过程中
      // 保存按钮要挡住，否则会拿空字符串把文件覆盖掉。
      const [modeDetailBusy, setModeDetailBusy] = useState(false);
      // 卡片上的流程图是懒加载的：只有点了「看流程」的那一条才去读详情文件，
      // 其余卡片一个字节都不付。缓存按 id 存整份详情文本。
      const [modeDetails, setModeDetails] = useState({});

      const loadModes = useCallback(async () => {
        try {
          const data = await call('modesLoad', {});
          if (data && data.ok === true) {
            setModes({
              workflows: Array.isArray(data.workflows) ? data.workflows : [],
              goals: Array.isArray(data.goals) ? data.goals : [],
              defaultWorkflow: typeof data.defaultWorkflow === 'string' ? data.defaultWorkflow : '',
            });
            setModePath(typeof data.path === 'string' ? data.path : '');
          }
        } catch (error) {
          /* keep whatever we already had */
        }
      }, []);

      const load = useCallback(async () => {
        setStatus('loading');
          const sidAtLoad=activeSession;
        try {
          const data = await call('load');
          if (!data || data.ok !== true) throw new Error((data && data.error) || '读取失败');
          const docMap = {};
          const savedMap = {};
          if(sidAtLoad!==activeSession){void load();return}
          setApproval(data.approval||'manual');setDevice(data.device);setEditing(data.editing||'');
          const rawMap = {};
          let stale = false;
          for (const entry of data.files) {
            rawSnapshots.current[entry.file] = entry.content;
            if (!entry.doc || typeof entry.doc !== 'object') {
              stale = true;
              rawMap[entry.file] = entry.content || '';
            }
            const doc = entry.doc || { title: '', comments: [], preamble: [], groups: [] };
            docMap[entry.file] = doc;
            savedMap[entry.file] = JSON.stringify(doc);
          }
          setDocs(docMap);
          setSavedDocs(savedMap);
          setRaws(rawMap);
          setStaleHost(stale);
          setReport(data.injection || null);
          setTiers(data.tiers && typeof data.tiers === 'object' ? data.tiers : {});
          setDir(data.dir || '');
          setCapture(
            data.autoCapture && typeof data.autoCapture.on === 'boolean'
              ? { on: data.autoCapture.on, source: data.autoCapture.source || '' }
              : { on: false, source: '' },
          );
          setStatus('ready');
        } catch (error) {
          setStatus('error');
          setMessage({
            kind: 'err',
            text:
              '读取失败：' + String(error && error.message ? error.message : error) +
              '（若刚装好，插件宿主端还没重启加载——重启 DeepSeek Harness 后即可。）',
          });
        }
      }, []);

      // The waiting area is server state that only I add to; the panel mirrors it.
      const loadSuggestions = useCallback(async () => {
        try {
          const data = await call('suggestions');
          if (data && data.ok === true) {
            const items = data.items || [];
            if(data.approval)setApproval(data.approval);
            const stamp=items.filter(i=>i.autoWrite).map(i=>i.id+'-'+(i.revertedAt||'')).join();
            if(latestAuto.current!==null&&latestAuto.current!==stamp)void sync(snapshot.current.editing);
            latestAuto.current=stamp;
            setSuggestions(items);
            // The sidebar icon keeps its own count; tell it a decision just
            // changed so the dot disappears immediately instead of up to 10s later.
            try {
              window.dispatchEvent(new Event('umem-suggestions-changed'));
            } catch (error) {
              /* not a browser context: nothing to notify */
            }
            // Seed each 补充框 from what the server recorded (written when the
            // user clicked 采纳). A box the user is already typing in keeps its
            // draft — the 5s poll must never wipe half-written text.
            setNotes(function (prev) {
              const next = Object.assign({}, prev);
              for (const item of items) {
                if (typeof next[item.id] !== 'string') {
                  next[item.id] = typeof item.userNote === 'string' ? item.userNote : '';
                }
              }
              return next;
            });
          }
        } catch (error) {
          /* keep whatever we already had */
        }
      }, []);

      // 临时记忆是宿主侧的 store，面板只是镜子：读、写、归档都过路由。
      const loadTemp = useCallback(async () => {
        try {
          const data = await call('tempLoad');
          if (data && data.ok === true) {
            setTemps(Array.isArray(data.items) ? data.items : []);
            setTempPath(typeof data.path === 'string' ? data.path : '');
            setTempEnabled(data.enabled !== false);
            setTempKnown(true);
          }
        } catch (error) {
          /* keep whatever we already had */
        }
      }, []);

      useEffect(() => {
        void load();
        void loadSuggestions();
        void loadTemp();
        void loadModes();
      }, [load, loadSuggestions, loadTemp, loadModes]);

      // Both mirrored tabs are polled on one timer, whatever tab is showing: the
      // badge counts on the tab strip are how the user notices that a temp entry
      // was written or archived mid-turn, so they must stay live while another
      // tab is open. Both reads are cheap (local files, the host's in-process
      // store), and a poll never overwrites half-typed text: the 补充草稿 keeps
      // its draft, the editor keeps its own state.
      useEffect(
        function () {
          const handle = setInterval(function () {
            void loadSuggestions();
            void loadTemp();
          }, 5000);
          return function () {
            clearInterval(handle);
          };
        },
        [loadSuggestions, loadTemp],
      );

      // 一个 profile 把 tempMemory 关掉时，这个标签页仍然留着：点进去会说明
      // 为什么用不了、开关在哪。这里曾经把 active 弹回第一个文件页，结果点一下
      // 就被弹回去，看起来像「点不进」——比直接说明原因更糟，所以不弹了。

      // 复用面板现有保存通道。只覆盖被选中的条目，先核对快照，不能连带提交其他草稿。
      async function savePoint(source, draft) {
        if (saving || status !== 'ready' || staleHost) throw new Error('请等面板加载完成后重试。');
        const conflict = '原文已变化。请先复制草稿，再刷新面板核对。';
        if (source.temp) {
          const item = source.temp;
          if (tempBusy || tempForm.id === item.id) throw new Error('请先结束临时记忆页的编辑。');
          const current = await call('tempLoad');
          const live = current && current.ok && (current.items || []).find(x => x.id === item.id);
          if (!live || live.status !== 'open' || live.body !== item.body || live.title !== item.title || live.kind !== item.kind)
            throw new Error(conflict);
          const result = await call('tempSave', {id:item.id,kind:item.kind,title:draft.title.trim(),body:draft.body.trim()});
          if (!result || !result.ok) throw new Error((result && result.error) || '保存失败');
          const items = result.items || [];
          setTemps(items); setPreview(null);
          return items.filter(x=>x.status === 'open');
        }
        const {file,index,raw} = source;
        if (!savedDocs[file] || docSignature(docs[file]) !== savedDocs[file])
          throw new Error('这一节还有未保存的修改。请先回面板保存或放弃改动。');
        const current = await call('load');
        const fresh = current && current.ok && current.files.find(f=>f.file===file);
        if (!fresh || fresh.content !== rawSnapshots.current[file] || docSignature(fresh.doc) !== savedDocs[file])
          throw new Error(conflict);
        const doc = cloneDoc(docs[file]);
        const pos = entryAt(doc,index);
        if (!pos || pos.list[pos.at].text !== raw) throw new Error(conflict);
        const value = draft.body.trim();
        if (/^(?:#{1,3}\s|<!--\s*keep\s*-->)|(?:\n\s*\n|\n(?:#{1,3}\s|[-*+]\s))/i.test(value))
          throw new Error('请一次编辑一条。新增分组或拆分条目请回面板操作。');
        const start = raw.indexOf(seaText(raw));
        pos.list[pos.at].text = raw.slice(0,start) + value + raw.slice(start + seaText(raw).length);
        const result = await call('saveDoc',{file,doc,expected:rawSnapshots.current[file]});
        if (!result || !result.ok) throw new Error((result && result.error) || '保存失败');
        const updated = result.doc || doc;
        rawSnapshots.current[file] = result.content;
        setDocs(prev=>Object.assign({},prev,{[file]:updated}));
        setSavedDocs(prev=>Object.assign({},prev,{[file]:docSignature(updated)}));
        if (result.report) setReport(result.report);
        setPreview(null);
        return null;
      }


      const dirty = FILES.some((entry) => docSignature(docs[entry.file]) !== (savedDocs[entry.file] || ''));

      // 视图设置：藏起来的标签页只是不画出来，文件照旧加载、照旧注入。设置页
      // 本身永远可见，否则一旦把入口藏了就没有地方改回来。
      const visibleTabs = TABS.filter(
        (entry) => entry.file === SETTINGS_KEY || ui.hidden.indexOf(entry.file) < 0,
      );
      useEffect(
        function () {
          if (isKnownVisible(active, ui.hidden)) return;
          const fallback = visibleTabs.length > 0 ? visibleTabs[0].file : SETTINGS_KEY;
          setActive(fallback);
          writeActiveTab(fallback);
        },
        [active, ui.hidden],
      );

      // The switch is the only control that must act the moment it is clicked:
      // it writes the state file on the host and the host re-publishes the
      // injected block from it, with no restart in between.
      const flipCapture = useCallback(async function (next) {
        setCaptureBusy(true);
        try {
          const data = await call('autoCapture', { on: next });
          if (!data || data.ok !== true) throw new Error((data && data.error) || '设置失败');
          setCapture({ on: data.autoCapture.on, source: data.autoCapture.source || '' });
          setMessage({
            kind: 'ok',
            text:
              next
                ? '自动提议提醒已开启，下一轮对话起生效。AI 的提议将按当前审批方式处理。'
                : '自动提议提醒已关闭：AI 不再主动提议，系统提示词回到逐字节和以前一样。',
          });
        } catch (error) {
          setMessage({ kind: 'err', text: '设置失败：' + String(error && error.message ? error.message : error) });
        } finally {
          setCaptureBusy(false);
        }
      }, []);

      const save = useCallback(async () => {
        if (staleHost) {
          setMessage({
            kind: 'warn',
            text: '宿主还是旧版：现在保存会用空文档覆盖这一节。先重启 DeepSeek Harness，记忆文件本身没有丢。',
          });
          return;
        }
        setSaving(true);
        setMessage(null);
        try {
          const data = await call('saveDoc', { file: active, doc: docs[active],expected:rawSnapshots.current[active],...(active===ENV_FILE?{deviceId:editing,editDevice:editing}:{}) });
          setPreview(null);
          if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
          rawSnapshots.current[active] = data.content;
          const doc = data.doc || docs[active];
          setDocs(function (prev) {
            const next = Object.assign({}, prev);
            next[active] = doc;
            return next;
          });
          setSavedDocs(function (prev) {
            const next = Object.assign({}, prev);
            next[active] = JSON.stringify(doc);
            return next;
          });
          if (data.report) setReport(data.report);
          setMessage({ kind: 'ok', text: '已保存。' + (data.injection || '') });
        } catch (error) {
          setMessage({
            kind: 'err',
            text: '保存失败：' + String(error && error.message ? error.message : error),
          });
        } finally {
          setSaving(false);
        }
      }, [active, docs, staleHost, editing]);

      // 注入层级：常驻 / 索引 / 手动。改的是「进不进上下文」，所以每次改完
      // 都用宿主回来的 report 刷新页头数字——面板不自己推算预算。
      const setTier = useCallback(async function (file, tier) {
        try {
          const data = await call('setTier', { file: file, tier: tier });
          if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
          setTiers(data.tiers && typeof data.tiers === 'object' ? data.tiers : {});
          if (data.injection) setReport(data.injection);
          setPreview(null);
          setMessage({
            kind: 'ok',
            text:
              tier === 'always'
                ? `「${file}」改回常驻：整段会进上下文。`
                : tier === 'index'
                  ? `「${file}」改为索引：上下文里只留标题与首句，AI 需要时用 memory_read 取全文。`
                  : `「${file}」改为手动：完全不进上下文，只在索引里点名。`,
          });
        } catch (error) {
          setMessage({
            kind: 'err',
            text: '层级保存失败：' + String(error && error.message ? error.message : error),
          });
        }
      }, []);

      // 注入预览：不推导、不缓存，直接向宿主取一次它此刻正在用的文本。这是
      // 「为什么模型没照做」唯一能被看见的答案。
      const togglePreview = useCallback(async function () {
        if (preview !== null) {
          setPreview(null);
          return;
        }
        setPreviewBusy(true);
        try {
          const before=activeSession;
          const data = await call('preview');if(before!==activeSession)return;
          if (!data || data.ok !== true) throw new Error((data && data.error) || '读取预览失败');
          setPreview(data);
        } catch (error) {
          setMessage({ kind: 'err', text: '预览失败：' + String(error && error.message ? error.message : error) });
        } finally {
          setPreviewBusy(false);
        }
      }, [preview]);

      // The one action the model can never take: deciding.
      const resolve = useCallback(
        async (id, decision, extra) => {
          setBusyId(id);
          setMessage(null);
          try {
            const data = await call(
              'resolveSuggestion',
              Object.assign({ id: id, decision: decision }, extra || {}),
            );
            if (!data || data.ok !== true) throw new Error((data && data.error) || '操作失败');
            const wrote = Boolean(extra) && typeof extra.note === 'string' && extra.note.trim() !== '';
            setMessage({
              kind: 'ok',
              text:
                decision === 'accept'
                  ? '已采纳 #' + id + '。AI 下一轮会收到通知，然后把它总结进记忆。' +
                    (wrote ? '用户写的补充会一起交给 AI（和原文冲突时以补充为准）。' : '') +
                    '在 AI 下一轮开跑之前，这里随时可以撤销。'
                  : decision === 'decline'
                    ? '已标为不采纳 #' + id + '。AI 下一轮会收到「不要写这条」的通知。' +
                      (wrote ? '补充会一起交给 AI —— 它说明为什么不采纳，或者正确做法是什么。' : '') +
                      '在 AI 下一轮开跑之前，这里随时可以撤销。'
                    : decision === 'revoke'
                      ? '已撤销 #' + id + '。它回到「待用户决定」：可以改补充，也可以重新采纳或不采纳。'
                      : '已忽略 #' + id + '：它不会被写入，也不会通知 AI。',
            });
          } catch (error) {
            setMessage({
              kind: 'err',
              text: '操作失败：' + String(error && error.message ? error.message : error),
            });
          } finally {
            setBusyId('');
            // 成功失败都刷新：撤销正好撞上「AI 下一轮已开始」时，面板必须立刻
            // 显示真实状态，而不是让用户以为撤销成功了。
            await loadSuggestions();
          }
        },
        [loadSuggestions],
      );

      // ---- 临时记忆面板动作 -------------------------------------------------
      // 四个动作共用一套 busy 标记：连点时按钮是禁用的，不会重复提交。
      const tempAction = useCallback(
        async function (action, extra, okText) {
          setTempBusy(action + ':' + (extra.id || ''));
          setMessage(null);
          try {
            const data = await call(action, extra);
            if (!data || data.ok !== true) throw new Error((data && data.error) || '操作失败');
            setTemps(Array.isArray(data.items) ? data.items : []);
            if (typeof okText === 'string' && okText !== '') setMessage({ kind: 'ok', text: okText });
          } catch (error) {
            setMessage({
              kind: 'err',
              text: '操作失败：' + String(error && error.message ? error.message : error),
            });
          } finally {
            setTempBusy('');
            await loadTemp();
          }
        },
        [loadTemp],
      );

      const tempSubmit = useCallback(
        async function () {
          const editing = tempForm.id !== '';
          if (tempForm.title.trim() === '' || tempForm.body.trim() === '') {
            setMessage({ kind: 'err', text: '标题和正文都要填。' });
            return;
          }
          setTempBusy('save');
          setMessage(null);
          try {
            const data = await call('tempSave', {
              id: tempForm.id,
              kind: tempForm.kind,
              title: tempForm.title,
              body: tempForm.body,
            });
            if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
            setTemps(Array.isArray(data.items) ? data.items : []);
            setTempForm({ id: '', kind: tempForm.kind, title: '', body: '' });
            setMessage({
              kind: 'ok',
              text: editing
                ? '已更新 #' + tempForm.id + '，AI 下一步就能看到新内容。'
                : '已新增 #' + data.id + '：AI 下一轮开始时就带着它。做完跟 AI 说一声，或者回来点「标记完成」——它会立刻从注入里消失。',
            });
          } catch (error) {
            setMessage({
              kind: 'err',
              text: '保存失败：' + String(error && error.message ? error.message : error),
            });
          } finally {
            setTempBusy('');
            await loadTemp();
          }
        },
        [tempForm, loadTemp],
      );

      const tempEdit = useCallback(function (item) {
        setTempForm({ id: item.id, kind: item.kind, title: item.title, body: item.body });
        setMessage({ kind: 'ok', text: '正在编辑 #' + item.id + '：改完点「保存修改」才生效。' });
      }, []);

      const tempReset = useCallback(function () {
        setTempForm({ id: '', kind: 'handoff', title: '', body: '' });
        setMessage(null);
      }, []);

      // ---- 工作流 / 短期目标 面板动作 ---------------------------------------
      // 列表只有四种写操作：存一条、删一条、设默认、开关一次会话的选择。
      // 每次写完都重读，面板显示的就是磁盘上的东西，而不是客户端的推测。

      // 编辑带详情的工作流时，先把详情文件的整份正文取回来。服务端保存的是
      // 整份文本，不取就改等于清空。
      const openModeEditor = useCallback(async function (kind, item, visual) {
        setMessage(null);
        const file = typeof item.file === 'string' ? item.file : '';
        setModeForm({
          kind: kind,
          id: item.id,
          name: item.name,
          body: item.body,
          file: file,
          detail: '',
          visual: !!visual,
          detailLoaded: file === '',
          picked: '',
          edge: null,
        });
        if (file === '') return;
        setModeDetailBusy(true);
        try {
          const data = await call('modeDetail', { id: item.id });
          if (data && data.ok === true) {
            setModeForm(function (prev) {
              if (prev === null || prev.id !== item.id) return prev;
              return Object.assign({}, prev, {
                detail: typeof data.text === 'string' ? data.text : '',
                detailLoaded: true,
              });
            });
          } else {
            setMessage({ kind: 'err', text: '详情读取失败：' + String((data && data.error) || '未知原因') });
          }
        } catch (error) {
          setMessage({ kind: 'err', text: '详情读取失败：' + String(error && error.message ? error.message : error) });
        } finally {
          setModeDetailBusy(false);
        }
      }, []);

      const modeSubmit = useCallback(
        async function () {
          if (modeForm === null) return;
          let { body, file: fileName, detail } = modeForm;
          if (modeForm.visual) {
            if (!modeForm.detailLoaded || modeDetailBusy) return;
            const graph = modeForm.graph || graphDraft(detail);
            const problem = graphProblem(graph);
            if (problem || !graph.length || !modeForm.name.trim()) {
              setMessage({kind:'err',text:problem || '请填写工作流名称并添加流程框。'}); return;
            }
            detail = graphText(detail, graph);
            if (!fileName) fileName = 'flow-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2,10) + '.md';
            if (!body.trim() || body.trim() === graphOutline(graphDraft(modeForm.detail)).trim()) body = graphOutline(graph);
          }
          if (modeForm.name.trim() === '' || body.trim() === '') {
            setMessage({ kind: 'err', text: '名称和正文都要填。' });
            return;
          }
          const editing = modeForm.id !== '';
          setModeBusy('save');
          setMessage(null);
          try {
            const payload = {
              kind: modeForm.kind,
              id: modeForm.id,
              name: modeForm.name,
              body: body,
            };
            // 空文件名 = 这条工作流没有树状详情，字段不出现，老数据格式不变。
            const file = typeof fileName === 'string' ? fileName.trim() : '';
            if (file !== '') payload.file = file;
            // 只在真正拿到过详情正文、或者用户写过时发；否则不发，服务端不会
            // 覆盖已有文件（加载失败时保存不该把详情抹掉）。
            if (typeof detail === 'string' && detail.trim() !== '') payload.detail = detail;
            if (modeForm.visual && modeForm.file && editing) {
              const current = await call('modeDetail', {id:modeForm.id});
              if (!current || !current.ok || current.text !== modeForm.detail)
                throw new Error('详情已变化或无法核对，请重新打开后再编辑。');
            }
            const data = await call('modeSave', payload);
            if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
            setModes({
              workflows: Array.isArray(data.workflows) ? data.workflows : [],
              goals: Array.isArray(data.goals) ? data.goals : [],
              defaultWorkflow: typeof data.defaultWorkflow === 'string' ? data.defaultWorkflow : '',
            });
            setModePath(typeof data.path === 'string' ? data.path : '');
            setModeForm(null);
            // 保存后详情可能变了，卡片上那张缓存的流程图作废。
            setModeDetails(function (prev) {
              if (typeof prev[modeForm.id] !== 'string') return prev;
              const next = Object.assign({}, prev);
              delete next[modeForm.id];
              return next;
            });
            setMessage({
              kind: 'ok',
              text: editing
                ? '已保存修改。正在进行的会话下一步就会用新正文。'
                : '已新增。去输入框上方的小按钮里把它选给某个会话。',
            });
          } catch (error) {
            setMessage({
              kind: 'err',
              text: '保存失败：' + String(error && error.message ? error.message : error),
            });
          } finally {
            setModeBusy('');
          }
        },
        [modeForm,modeDetailBusy],
      );

      // 完成 / 恢复一条短期目标：不删正文，只改 status；完成的即使被选中也不注入。
      const modeFinish = useCallback(async function (kind, item) {
        const done = item.status !== 'done';
        setModeBusy('finish:' + item.id);
        setMessage(null);
        try {
          const data = await call('modeSave', {
            kind: kind,
            id: item.id,
            name: item.name,
            body: item.body,
            status: done ? 'done' : 'open',
          });
          if (!data || data.ok !== true) throw new Error((data && data.error) || '操作失败');
          setModes({
            workflows: Array.isArray(data.workflows) ? data.workflows : [],
            goals: Array.isArray(data.goals) ? data.goals : [],
            defaultWorkflow: typeof data.defaultWorkflow === 'string' ? data.defaultWorkflow : '',
          });
          setMessage({
            kind: 'ok',
            text: done
              ? '已标为完成：它不会再注入任何会话；在「已完成」里可以恢复。'
              : '已恢复：选中的会话下一步会重新注入它。',
          });
        } catch (error) {
          setMessage({
            kind: 'err',
            text: '操作失败：' + String(error && error.message ? error.message : error),
          });
        } finally {
          setModeBusy('');
        }
      }, []);

      const modeRemove = useCallback(        async function (kind, item) {
          if (!window.confirm('删除「' + item.name + '」？删除后，选了它的会话会回到默认（工作流）或不再有目标（短期目标）。')) {
            return;
          }
          setModeBusy('delete:' + item.id);
          setMessage(null);
          try {
            const data = await call('modeDelete', { kind: kind, id: item.id });
            if (!data || data.ok !== true) throw new Error((data && data.error) || '删除失败');
            setModes({
              workflows: Array.isArray(data.workflows) ? data.workflows : [],
              goals: Array.isArray(data.goals) ? data.goals : [],
              defaultWorkflow: typeof data.defaultWorkflow === 'string' ? data.defaultWorkflow : '',
            });
            if (modeForm !== null && modeForm.id === item.id) setModeForm(null);
            setModeDetails(function (prev) {
              if (typeof prev[item.id] !== 'string') return prev;
              const next = Object.assign({}, prev);
              delete next[item.id];
              return next;
            });
            setMessage({ kind: 'ok', text: '已删除「' + item.name + '」。' });
          } catch (error) {
            setMessage({
              kind: 'err',
              text: '删除失败：' + String(error && error.message ? error.message : error),
            });
          } finally {
            setModeBusy('');
          }
        },
        [modeForm],
      );

      const modeDefault = useCallback(
        async function (item) {
          const next = modes.defaultWorkflow === item.id ? '' : item.id;
          setModeBusy('default:' + item.id);
          setMessage(null);
          try {
            const data = await call('modeDefault', { id: next });
            if (!data || data.ok !== true) throw new Error((data && data.error) || '设置失败');
            setModes({
              workflows: Array.isArray(data.workflows) ? data.workflows : [],
              goals: Array.isArray(data.goals) ? data.goals : [],
              defaultWorkflow: typeof data.defaultWorkflow === 'string' ? data.defaultWorkflow : '',
            });
            setMessage({
              kind: 'ok',
              text: next === '' ? '已取消默认工作流：没显式选过的会话不再带工作流。' : '已把「' + item.name + '」设为默认工作流。',
            });
          } catch (error) {
            setMessage({
              kind: 'err',
              text: '设置失败：' + String(error && error.message ? error.message : error),
            });
          } finally {
            setModeBusy('');
          }
        },
        [modes.defaultWorkflow],
      );

      const style = h('style', { key: 'umem-style' }, CSS);

      if (status === 'loading') {
        return h('div', { className: 'umem-root' }, style, h('div', { className: 'umem-center' }, '正在读取记忆…'));
      }

      if (status === 'error') {
        return h(
          'div',
          { className: 'umem-root' },
          style,
          h(
            'div',
            { className: 'umem-center' },
            h('div', null, h('div', null, message ? message.text : '读取失败'), h('div', { style: { marginTop: 16 } },
              h('button', { className: 'umem-btn', onClick: function () { void load(); } }, '重试'))),
          ),
        );
      }

      const isPending = active === PENDING_KEY;
      const isTemp = active === TEMP_KEY;
      const isWorkflow = active === WORKFLOW_KEY;
      const isGoal = active === GOAL_KEY;
      const isSettings = active === SETTINGS_KEY;
      const isSkill = active === SKILL_KEY;
      // 伪标签页背后都没有记忆文件：没有编辑器，也没有「未保存」可言。
      const isPseudo = isPending || isTemp || isWorkflow || isGoal || isSettings || isSkill;
      const current = isPseudo
        ? TABS.find((entry) => entry.file === active) || TABS[TABS.length - 1]
        : FILES.find((entry) => entry.file === active) || FILES[0];
      const isDirty = isPseudo ? false : docSignature(docs[active]) !== (savedDocs[active] || '');
      const waiting = suggestions.filter((item) => item.status === 'pending').length;
      const tempOpen = temps.filter((item) => item.status === 'open').length;

      // A memory file's Chinese name, for a suggestion's target.
      function targetTitle(file) {
        const hit = FILES.find((entry) => entry.file === file);
        return (hit ? hit.title : file) + '（' + file + '）';
      }

      const STAGE = {
        pending: '待用户决定',
        accepted: '已采纳 · 可撤销，等 AI 下一轮写入',
        delivered: '通知已送达 · 处理中',
        done: '已完成',
        dismissed: '已忽略',
        declined: '已不采纳',
      };

      function waitingArea() {
        const live = suggestions.filter(
          (item) => item.status !== 'dismissed' && item.status !== 'done',
        );
        const archived = suggestions.filter((item) => item.status === 'done').slice(-5);
        const visible = live.concat(archived);
        if (visible.length === 0) {
          return h(
            'div',
            { className: 'umem-center' },
            h(
              'div',
              null,
              '待确认区是空的。',
              h(
                'div',
                { style: { marginTop: 10 } },
                'AI 提议与处理记录会显示在这里。',
              ),
            ),
          );
        }
        return h(
          'div',
          { className: 'umem-list' },
          visible.map(function (item) {
            const isOpen = item.status === 'pending';
            const isAccepted = item.status === 'accepted';
            const isDelivered = item.status === 'delivered';
            const recorded = typeof item.userNote === 'string' ? item.userNote.trim() : '';
            return h(
              'div',
              { key: item.id, className: 'umem-card', 'data-open': isOpen ? '1' : '0' },
              h(
                'div',
                { className: 'umem-cardhead' },
                h('span', { className: 'umem-id' }, '#' + item.id),
                h('span', { className: 'umem-target' }, targetTitle(item.file)+(item.file===ENV_FILE&&device?' · '+(device.devices.find(d=>d.id===(item.targetDevice??'local'))?.name||'无可用档案'):'')),
                h('span', { className: 'umem-stage' }, item.revertedAt?'已撤回':item.autoWrite?'已直接写入':STAGE[item.status] || item.status),
              ),
              h('pre', { className: 'umem-text' }, item.text),
              item.why ? h('div', { className: 'umem-why' }, '理由：' + item.why) : null,
              item.note ? h('div', { className: 'umem-why' }, '结果：' + item.note) : null,
              item.autoWrite&&!item.revertedAt?cxBtn('撤回写入',()=>undoAuto(item.id),false,changing):null,
              // 补充框只给「待用户决定」的卡片：落盘只发生在点「采纳」那一刻。
              isOpen
                ? h('textarea', {
                    className: 'umem-note',
                    rows: 2,
                    spellCheck: false,
                    disabled: busyId !== '',
                    placeholder:
                      '补充说明（可选）：点「采纳」或「不采纳」时，它都会和 AI 提议的原文一起交给下一轮的 AI（冲突时以补充为准）；点「忽略」则什么都不发。',
                    value: notes[item.id] || '',
                    onChange: function (event) {
                      const value = event.target.value;
                      setNotes(function (prev) {
                        const next = Object.assign({}, prev);
                        next[item.id] = value;
                        return next;
                      });
                    },
                  })
                : recorded !== ''
                  ? h('div', { className: 'umem-note-ro' }, '用户的补充：' + recorded)
                  : null,
              isOpen
                ? h(
                    'div',
                    { className: 'umem-cardfoot' },
                    h(
                      'button',
                      {
                        className: 'umem-btn',
                        disabled: busyId !== '',
                        onClick: function () {
                          void resolve(item.id, 'accept', { note: notes[item.id] || '' });
                        },
                      },
                      busyId === item.id ? '处理中…' : '采纳',
                    ),
                    // 不采纳 ≠ 忽略：不采纳会把「不要写这条」连同补充交给下一轮的
                    // AI，忽略则是静默丢弃。这就是第三个动作存在的理由。
                    h(
                      'button',
                      {
                        className: 'umem-btn',
                        disabled: busyId !== '',
                        onClick: function () {
                          void resolve(item.id, 'decline', { note: notes[item.id] || '' });
                        },
                      },
                      '不采纳',
                    ),
                    h(
                      'button',
                      {
                        className: 'umem-btn',
                        disabled: busyId !== '',
                        onClick: function () {
                          void resolve(item.id, 'dismiss');
                        },
                      },
                      '忽略',
                    ),
                  )
                : isAccepted
                  ? h(
                      'div',
                      { className: 'umem-cardfoot' },
                      h(
                        'button',
                        {
                          className: 'umem-btn',
                          disabled: busyId !== '',
                          onClick: function () {
                            void resolve(item.id, 'revoke');
                          },
                        },
                        busyId === item.id ? '撤销中…' : '撤销采纳',
                      ),
                      h(
                        'span',
                        { className: 'umem-msg' },
                        '已采纳，还没交给 AI 下一轮。撤销后它回到「待用户决定」，可以改完补充再采纳。',
                      ),
                    )
                  : item.status === 'declined'
                    ? h(
                        'div',
                        { className: 'umem-cardfoot' },
                        h(
                          'button',
                          {
                            className: 'umem-btn',
                            disabled: busyId !== '',
                            onClick: function () {
                              void resolve(item.id, 'revoke');
                            },
                          },
                          busyId === item.id ? '撤销中…' : '撤销不采纳',
                        ),
                        h(
                          'span',
                          { className: 'umem-msg' },
                          item.declinedDeliveredAt !== undefined
                            ? '已不采纳，理由/补充已经交给 AI 了（不会写入记忆）。'
                            : '已不采纳：不会写入记忆，AI 下一轮开跑之前还可以撤销；补充会跟通知一起交给 AI。',
                        ),
                      )
                    : isDelivered
                      ? h(
                          'div',
                          { className: 'umem-cardfoot' },
                          h(
                            'span',
                            { className: 'umem-msg' },
                            '这条已经交给 AI 下一轮了，撤销来不及；要改就在对话里直接跟 AI 说。',
                          ),
                        )
                      : null,
            );
          }),
        );
      }

      const KIND_LABEL = { handoff: '交接', stage: '阶段目标', waiting: '等待项' };
      const KIND_NOTE = {
        handoff: '交接：写给「另一个对话」的交付信息——目标、现状、下一步、关键路径、怎么算验收通过。',
        stage: '阶段目标（旧类型，不再新建）：会话内的目标请用「短期目标」；这里只保留旧条目供查看/归档。',
        waiting: '等待项：等某个条件满足再执行的任务（通常就是本对话自己等）。',
      };

      // 时间戳直接截断显示：面板只用来认人，不需要精确到秒。
      function shortTime(value) {
        if (typeof value !== 'string' || value === '') return '（无时间）';
        return value.replace('T', ' ').slice(0, 16);
      }

      function tempArea() {
        if (!tempEnabled) {
          return h(
            'div',
            { className: 'umem-center' },
            h(
              'div',
              null,
              '临时记忆没有启用。',
              h(
                'div',
                { style: { marginTop: 10 } },
                '它的开关在插件配置里：把 tempMemory 设为 true 并重载插件（改 profile 的 cordis.patch.yml 之后要重启 DeepSeek Harness）后，注入的「临时记忆」一节、temp_memory / temp_memory_done 两个工具，以及这个面板才会挂上。',
              ),
            ),
          );
        }
        const open = temps.filter((item) => item.status === 'open');
        const archived = temps.filter((item) => item.status === 'done').slice(-8).reverse();
        const busy = tempBusy !== '';
        const card = function (item) {
          const isOpen = item.status === 'open';
          const id = item.id;
          return h(
            'div',
            {
              key: id,
              className: 'umem-card',
              'data-open': isOpen ? '1' : '0',
              'data-muted': isOpen ? '0' : '1',
            },
            h(
              'div',
              { className: 'umem-cardhead' },
              h('span', { className: 'umem-id' }, '#' + id),
              h('span', { className: 'umem-target' }, item.title),
              h(
                'span',
                { className: 'umem-stage' },
                (KIND_LABEL[item.kind] || item.kind) + (isOpen ? '' : ' · 已归档'),
              ),
            ),
            h('pre', { className: 'umem-text' }, item.body),
            item.note ? h('div', { className: 'umem-why' }, '结果：' + item.note) : null,
            h(
              'div',
              { className: 'umem-why' },
              (isOpen ? '创建于 ' : '归档于 ') +
                shortTime(isOpen ? item.createdAt : item.doneAt || item.updatedAt),
            ),
            h(
              'div',
              { className: 'umem-cardfoot' },
              h(
                'button',
                {
                  className: 'umem-btn',
                  disabled: busy,
                  onClick: function () {
                    // `done` is the target state, not a toggle: an open card
                    // archives, an archived card goes back to open.
                    void tempAction(
                      'tempDone',
                      { id: id, done: isOpen },
                      isOpen
                        ? '已归档 #' + id + '：它立刻从注入里消失，数据还在下面，随时能恢复。'
                        : '已把 #' + id + ' 恢复为活跃：AI 下一轮又能看到它了。',
                    );
                  },
                },
                isOpen ? '标记完成' : '恢复为活跃',
              ),
              h(
                'button',
                { className: 'umem-btn', disabled: busy, onClick: function () { tempEdit(item); } },
                '编辑',
              ),
              h(
                'button',
                {
                  className: 'umem-btn',
                  disabled: busy,
                  onClick: function () {
                    void tempAction('tempDelete', { id: id }, '已删除 #' + id + '（连归档一起）。');
                  },
                },
                '删除',
              ),
              isOpen
                ? h('span', { className: 'umem-msg' }, '「标记完成」= 从注入里拿掉；「删除」= 连存档一起删。')
                : null,
            ),
          );
        };
        return h(
          'div',
          { className: 'umem-list' },
          h(
            'div',
            { className: 'umem-form' },
            h(
              'div',
              { className: 'umem-formrow' },
              h(
                'select',
                {
                  className: 'umem-select',
                  disabled: busy,
                  value: tempForm.kind,
                  onChange: function (event) {
                    const value = event.target.value;
                    setTempForm((prev) => Object.assign({}, prev, { kind: value }));
                  },
                },
                (tempForm.kind === 'stage' ? ['handoff', 'stage', 'waiting'] : ['handoff', 'waiting']).map((kind) =>
                  h('option', { key: kind, value: kind }, KIND_LABEL[kind]),
                ),
              ),
              h('input', {
                className: 'umem-input',
                style: { flex: 1, minWidth: 220 },
                spellCheck: false,
                disabled: busy,
                placeholder: '一句话标题：这是什么、交给谁（等什么）',
                value: tempForm.title,
                onChange: function (event) {
                  const value = event.target.value;
                  setTempForm((prev) => Object.assign({}, prev, { title: value }));
                },
              }),
              tempForm.id !== ''
                ? h('span', { className: 'umem-badge' }, '编辑 #' + tempForm.id)
                : null,
            ),
            h('textarea', {
              className: 'umem-note umem-bigt',
              spellCheck: false,
              disabled: busy,
              placeholder:
                '正文（markdown）。交接条目请当成交付文档写：现在到哪一步、下一步做什么、关键路径、怎么算验收通过。',
              value: tempForm.body,
              onChange: function (event) {
                const value = event.target.value;
                setTempForm((prev) => Object.assign({}, prev, { body: value }));
              },
            }),
            h(
              'div',
              { className: 'umem-formrow' },
              h(
                'button',
                { className: 'umem-btn', disabled: busy, onClick: function () { void tempSubmit(); } },
                tempBusy === 'save' ? '保存中…' : tempForm.id === '' ? '新增一条' : '保存修改',
              ),
              tempForm.id !== ''
                ? h('button', { className: 'umem-btn', disabled: busy, onClick: tempReset }, '取消编辑')
                : null,
              h('span', { className: 'umem-msg' }, KIND_NOTE[tempForm.kind] || ''),
            ),
            h(
              'div',
              { className: 'umem-arch' },
              '存储位置：' + (tempPath || '（未知）') + '　|　当前活跃 ' + tempOpen + ' 条',
            ),
          ),
          open.length === 0 && archived.length === 0
            ? h(
                'div',
                { className: 'umem-center' },
                h(
                  'div',
                  null,
                  '临时记忆是空的。',
                  h(
                    'div',
                    { style: { marginTop: 10 } },
                    '这里放的是「还没做完的事」：跨对话的交接、阶段目标、等待项。它不会自动增长——AI 只在被明确要求时才写。',
                  ),
                ),
              )
            : null,
          open.map(card),
          archived.length > 0
            ? h(
                'div',
                { className: 'umem-formrow' },
                h(
                  'span',
                  { className: 'umem-msg', style: { flex: 1 } },
                  '归档 ' + archived.length + ' 条（不再注入）',
                ),
                h(
                  'button',
                  {
                    className: 'umem-btn',
                    disabled: busy,
                    onClick: function () {
                      void tempAction('tempCleanup', {}, '已清理全部已归档条目。');
                    },
                  },
                  '清空归档',
                ),
              )
            : null,
          archived.map(card),
        );
      }

      // 工作流 / 短期目标。两套列表在同一页，因为它们的生命周期一样：写一次，
      // 然后在每个会话里各选各的。卡片直接展开正文——这些是给模型看的指令，
      // 不是标题清单，看不懂正文就没法判断该选哪一条。
      // 卡片上的「看流程」：读一次详情文件、画出步骤图；再点一次收起并丢掉缓存。
      // 失败只报一句，不动任何数据。
      async function toggleModeFlow(item) {
        if (typeof item.file !== 'string' || item.file === '') return;
        if (typeof modeDetails[item.id] === 'string') {
          setModeDetails(function (prev) {
            const next = Object.assign({}, prev);
            delete next[item.id];
            return next;
          });
          return;
        }
        try {
          const data = await call('modeDetail', { id: item.id });
          if (!data || data.ok !== true) throw new Error((data && data.error) || '未知原因');
          setModeDetails(function (prev) {
            return Object.assign({}, prev, { [item.id]: typeof data.text === 'string' ? data.text : '' });
          });
        } catch (error) {
          setMessage({ kind: 'err', text: '流程读取失败：' + String(error && error.message ? error.message : error) });
        }
      }

      // 一条列表一个分页（0.9.1）：工作流讲「AI 该怎么干活」，短期目标讲「这次
      // 要做什么」。合在一页时，工作流一多就把目标挤到几屏之外，而两套正文都是
      // 长文本——同一页里读完两套不现实。存储仍是同一个 modes.json，芯片照旧。
      function modeArea(activeKind) {
        const busy = modeBusy !== '';
        const section = function (kind) {
          const list = kind === 'workflow' ? modes.workflows : modes.goals;
          // 树状详情：一条工作流可以把步骤正文放进 memory/workflows/<file>.md，
          // 常驻的只有上面那段骨架。文件名留空 = 没有详情，老格式一个字节都不变。
          const detailFields = function (keyPrefix) {
            if (kind !== 'workflow') return [];
            const fileValue = typeof modeForm.file === 'string' ? modeForm.file : '';
            const locked = busy || modeDetailBusy;
            const setField = function (patch) {
              setModeForm(function (prev) { return Object.assign({}, prev, patch); });
            };
            return [
              h(
                'div',
                { key: keyPrefix + 'file', className: 'umem-formrow' },
                h('input', {
                  className: 'umem-input',
                  style: { flex: 1 },
                  spellCheck: false,
                  disabled: locked,
                  placeholder: '步骤详情文件名（可空，例如 plugin.md）。填了它，正文只留骨架，步骤走到才读。',
                  value: fileValue,
                  onChange: function (event) {
                    const value = event.target.value;
                    setModeForm(function (prev) {
                      return Object.assign({}, prev, { file: value, detail: value.trim() === '' ? '' : prev.detail });
                    });
                  },
                }),
              ),
              fileValue.trim() === ''
                ? null
                : h(
                    'div',
                    { key: keyPrefix + 'hint', className: 'umem-msg' },
                    modeDetailBusy
                      ? '正在读取详情…'
                      : '详情文件：memory/workflows/' + fileValue.trim() + '（用 ## 步骤号 标题 分节；模型走到哪步读哪节）',
                  ),
              fileValue.trim() === ''
                ? null
                : h('textarea', {
                    key: keyPrefix + 'body',
                    className: 'umem-note umem-bigt',
                    spellCheck: false,
                    disabled: locked,
                    placeholder: '详情正文：用 ## 步骤号 分节，例如 ## P1.b 注入文本……',
                    value: modeForm.detail,
                    onChange: function (event) {
                      const value = event.target.value;
                      setField({ detail: value });
                    },
                  }),
              fileValue.trim() === ''
                ? null
                : h(StepGraph, {
                    key: keyPrefix + 'graph',
                    text: modeForm.detail,
                    picked: typeof modeForm.picked === 'string' ? modeForm.picked : '',
                    onPick: function (id) { setField({ picked: id, edge: null }); },
                    edge: modeForm.edge || null,
                    onPickEdge: function (edge) { setField({ edge: edge, picked: '' }); },
                    onAdd: function () {
                      const after = typeof modeForm.picked === 'string' ? modeForm.picked : '';
                      const added = insertStep(modeForm.detail, after, '新步骤');
                      setField({ detail: added.text, picked: added.id });
                    },
                  }),
              fileValue.trim() === '' || modeForm.detail.trim() === ''
                ? null
                : h(
                    'div',
                    { key: keyPrefix + 'graphtip', className: 'umem-msg' },
                    '点节点改这一步的正文；点连线改它的条件、换终点，或整条删掉。',
                  ),
              fileValue.trim() === '' || modeForm.detail.trim() === '' || !modeForm.edge
                ? null
                : h(EdgeEditor, {
                    key: keyPrefix + 'edge',
                    text: modeForm.detail,
                    edge: modeForm.edge,
                    onChange: setField,
                  }),
              fileValue.trim() === '' || modeForm.detail.trim() === '' || modeForm.picked === ''
                ? null
                : h(StepEditor, {
                    key: keyPrefix + 'step',
                    text: modeForm.detail,
                    picked: modeForm.picked,
                    onChange: setField,
                    onRemove: function (id) {
                      setField({ detail: removeStep(modeForm.detail, id), picked: '' });
                    },
                  }),
              fileValue.trim() === '' || modeForm.detail.trim() === ''
                ? null
                : h(ModeTree, { key: keyPrefix + 'preview', text: modeForm.detail }),
            ];
          };
          const visualEditor = (key) => {
            const locked = busy || modeDetailBusy || !modeForm.detailLoaded;
            const change = patch => setModeForm(prev => prev ? Object.assign({},prev,patch) : null);
            return h('div',{key, className:'umem-form umem-visual','data-wide':modeForm.expanded?'1':'0'},
              h('div',{className:'umem-dbar'},h('strong',null,'图形编辑'),
                h('input',{className:'umem-input','aria-label':'工作流名称',placeholder:'工作流名称',disabled:busy,value:modeForm.name,onChange:e=>change({name:e.target.value})}),
                h('button',{className:'umem-btn',onClick:()=>change({expanded:!modeForm.expanded})},modeForm.expanded?'退出大图':'展开大图')),
              message && message.kind==='err' && h('span',{role:'alert',className:'umem-dwarn'},message.text),
              !locked || busy ? h(GraphDesigner,{form:modeForm,locked,change}) :
                h('div',{className:'umem-msg'},modeDetailBusy?'正在读取流程…':'无法读取原详情，请取消后重新打开。'),
              h('details',{open:undefined},h('summary',null,'给 AI 的总体说明（留空自动生成）'),
                h('textarea',{className:'umem-note',value:modeForm.body,disabled:busy,'aria-label':'工作流总体说明',onChange:e=>change({body:e.target.value})})),
              h('div',{className:'umem-dbar'},
                h('button',{className:'umem-btn','data-active':'1',disabled:locked,onClick:()=>void modeSubmit()},busy?'保存中…':'保存流程'),
                h('button',{className:'umem-btn',disabled:busy,onClick:()=>setModeForm(null)},'取消')));
          };
          const card = function (item) {
            const isDefault = kind === 'workflow' && modes.defaultWorkflow === item.id;
            if (modeForm !== null && modeForm.kind === kind && modeForm.id !== '' && modeForm.id === item.id) {
              if (modeForm.visual) return visualEditor(item.id);
              return h(
                'div',
                { key: item.id, className: 'umem-form' },
                h(
                  'div',
                  { className: 'umem-formrow' },
                  h('input', {
                    className: 'umem-input',
                    style: { flex: 1 },
                    spellCheck: false,
                    disabled: busy,
                    placeholder: '名称（会话里的小按钮上显示这几个字）',
                    value: modeForm.name,
                    onChange: function (event) {
                      const value = event.target.value;
                      setModeForm((prev) => Object.assign({}, prev, { name: value }));
                    },
                  }),
                  h('span', { className: 'umem-badge' }, '编辑中'),
                ),
                h('textarea', {
                  className: 'umem-note umem-bigt',
                  spellCheck: false,
                  disabled: busy,
                  placeholder: '正文：AI 该怎么做。写具体规则、顺序、边界条件，别写口号。',
                  value: modeForm.body,
                  onChange: function (event) {
                    const value = event.target.value;
                    setModeForm((prev) => Object.assign({}, prev, { body: value }));
                  },
                }),
                h(ModeTree, { key: 'preview', text: modeForm.body }),
                ...detailFields('edit'),
                h(
                  'div',
                  { className: 'umem-formrow' },
                  h(
                    'button',
                    { className: 'umem-btn', disabled: busy, onClick: function () { void modeSubmit(); } },
                    modeBusy === 'save' ? '保存中…' : '保存修改',
                  ),
                  h('button', { className: 'umem-btn', disabled: busy, onClick: function () { setModeForm(null); } }, '取消'),
                ),
              );
            }
            return h(
              'div',
              { key: item.id, className: 'umem-card umem-modecard', 'data-on': isDefault ? '1' : '0' },
              h('div', { className: 'umem-cardhead' },
                h('span', { className: 'umem-target' }, item.name),
                isDefault ? h('span', { className: 'umem-badge' }, '默认') : null,
                kind === 'workflow' ? h('button',{className:'umem-btn',disabled:busy || !!modeForm,onClick:()=>void openModeEditor(kind,item,true)},'图形编辑') : null,
                typeof item.file === 'string' && item.file !== ''
                  ? h('span', { className: 'umem-badge' }, '树状详情')
                  : null,
                kind === 'goal' && item.status === 'done'
                  ? h('span', { className: 'umem-badge' }, '已完成')
                  : null,
                h('span', { className: 'umem-stage' }, item.body.length + ' 字'),
              ),
              h(ModeTree, { text: item.body }),
              typeof modeDetails[item.id] === 'string' ? h(StepGraph, { text: modeDetails[item.id], picked: '' }) : null,
              h(
                'div',
                { className: 'umem-cardfoot' },
                h(
                  'button',
                  {
                    className: 'umem-btn',
                    disabled: busy || !!modeForm,
                    onClick: function () { void openModeEditor(kind, item); },
                  },
                  '编辑',
                ),
                typeof item.file === 'string' && item.file !== ''
                  ? h(
                      'button',
                      {
                        className: 'umem-btn',
                        disabled: busy,
                        onClick: function () { void toggleModeFlow(item); },
                      },
                      typeof modeDetails[item.id] === 'string' ? '收起流程' : '看流程',
                    )
                  : null,
                kind === 'workflow'
                  ? h(
                      'button',
                      {
                        className: 'umem-btn',
                        disabled: busy || modeBusy === 'default:' + item.id,
                        onClick: function () { void modeDefault(item); },
                      },
                      isDefault ? '取消默认' : '设为默认',
                    )
                  : null,
                kind === 'goal'
                  ? h(
                      'button',
                      {
                        className: 'umem-btn',
                        disabled: busy || modeBusy === 'finish:' + item.id,
                        onClick: function () { void modeFinish(kind, item); },
                      },
                      item.status === 'done' ? '恢复' : '标为完成',
                    )
                  : null,
                h(
                  'button',
                  {
                    className: 'umem-btn',
                    disabled: busy || modeBusy === 'delete:' + item.id,
                    onClick: function () { void modeRemove(kind, item); },
                  },
                  '删除',
                ),
              ),
            );
          };
          const creating = modeForm !== null && modeForm.kind === kind && modeForm.id === '';
          return h(
            'div',
            { className: 'umem-modesec', key: kind },
            h(
              'div',
              { className: 'umem-sectitle' },
              h(
                'span',
                { className: 'umem-sub' },
                (kind === 'goal'
                  ? list.filter((item) => item.status !== 'done').length > 0
                    ? list.filter((item) => item.status !== 'done').length + ' 条未完成 · '
                    : ''
                  : list.length > 0
                    ? list.length + ' 条 · '
                    : '') +
                  (kind === 'workflow'
                    ? '可设一个默认；会话里没选过的就跟随默认'
                    : '没有默认，不选就完全不加——不会拿上一次的目标凑数'),
              ),
            ),
            list.length === 0 && !creating
              ? h('div', { className: 'umem-msg' }, '还没有。点下面的按钮写第一条；不写就什么都不影响。')
              : null,
            list.map(card),
            creating && modeForm.visual ? visualEditor('new-graph') : creating
              ? h(
                  'div',
                  { className: 'umem-form' },
                  h(
                    'div',
                    { className: 'umem-formrow' },
                    h('input', {
                      className: 'umem-input',
                      style: { flex: 1 },
                      spellCheck: false,
                      disabled: busy,
                      placeholder: kind === 'workflow' ? '工作流名称，例如：硬件模块验证' : '短期目标名称，例如：第 3 届光电赛 A 题',
                      value: modeForm.name,
                      onChange: function (event) {
                        const value = event.target.value;
                        setModeForm((prev) => Object.assign({}, prev, { name: value }));
                      },
                    }),
                    h('span', { className: 'umem-badge' }, '新建'),
                  ),
                  h('textarea', {
                    className: 'umem-note umem-bigt',
                    spellCheck: false,
                    disabled: busy,
                    placeholder: '正文：AI 在这个模式下该怎么干活／这个会话要完成什么。写具体约束与验收标准。',
                    value: modeForm.body,
                    onChange: function (event) {
                      const value = event.target.value;
                      setModeForm((prev) => Object.assign({}, prev, { body: value }));
                    },
                  }),
                  h(ModeTree, { key: 'preview', text: modeForm.body }),
                  ...detailFields('new'),
                  h(
                    'div',
                    { className: 'umem-formrow' },
                    h(
                      'button',
                      { className: 'umem-btn', disabled: busy, onClick: function () { void modeSubmit(); } },
                      modeBusy === 'save' ? '保存中…' : '保存',
                    ),
                    h('button', { className: 'umem-btn', disabled: busy, onClick: function () { setModeForm(null); } }, '取消'),
                  ),
                )
              : h(
                  'div',
                  { className: 'umem-btnRow' },
                  kind==='workflow' ? h('button',{className:'umem-btn','data-active':'1',disabled:busy || !!modeForm,
                    onClick:()=>{setModeForm({kind,id:'',name:'',body:'',file:'',detail:'',detailLoaded:true,visual:true,picked:'',graph:[]});setMessage(null);}},'＋ 图形新建') : null,
                  h(
                    'button',
                    {
                      className: 'umem-btn',
                      disabled: busy || !!modeForm,
                      onClick: function () {
                        setModeForm({ kind: kind, id: '', name: '', body: '', file: '', detail: '', detailLoaded: true, picked: '', edge: null });
                        setMessage(null);
                      },
                    },
                    kind === 'workflow' ? '＋ 新建工作流' : '＋ 新建短期目标',
                  ),
                ),
          );
        };
        return h(
          'div',
          { className: 'umem-modes' },
          section(activeKind),
          h(
            'div',
            { className: 'umem-arch' },
            '存储位置：' + (modePath || '（保存第一条时才创建）') + '　|　会话里的选择记在同一个文件里',
          ),
        );
      }

      // ---- 0.8.2：条目编辑器 -------------------------------------------------
      // 一份 doc 就是这一节的全部内容。编辑只改 doc（局部），保存时整份发回服务端
      // 重新 compose，所以面板永远不会把用户手写的记录文件重排。
      const activeDoc = docs[active] || null;
      const sectionReport =
        (active!==ENV_FILE||!device||editing===device.selected.device)&&report && Array.isArray(report.sections)
          ? report.sections.find(function (item) {
              return item.file === active;
            }) || null
          : null;

      // 有未保存改动时不显示「未注入」：那份 report 描述的是磁盘上的旧内容，拿它
      // 标新编辑的条目会撒谎。保存成功后 report 会刷新。
      const fitOf = function (index) {
        if (isDirty || !sectionReport || !Array.isArray(sectionReport.entries)) return 'full';
        const hit = sectionReport.entries.find(function (item) {
          return item.entryIndex === index;
        });
        return hit ? hit.fitted : 'full';
      };

      const editDoc = function (mutator) {
        setDocs(function (prev) {
          const next = Object.assign({}, prev);
          const doc = cloneDoc(prev[active]);
          mutator(doc);
          next[active] = doc;
          return next;
        });
      };

      const newEntry = function (list) {
        const prev = list.length > 0 ? list[list.length - 1] : null;
        return {
          kind: 'bullet',
          text: '新的一条记忆',
          sep: prev && prev.kind === 'bullet' ? '\n' : '\n\n',
        };
      };

      const entryCard = function (entry, index) {
        const fit = fitOf(index);
        const size = Array.from(String(entry.text || '')).length;
        const lines = String(entry.text || '').split('\n').length;
        return h(
          'div',
          { key: 'entry-' + index, className: 'umem-entry', 'data-fit': fit },
          h(
            'div',
            { className: 'umem-entryhead' },
            h('span', null, '#' + (index + 1)),
            fit === 'dropped'
              ? h('span', { className: 'umem-chip', 'data-kind': 'warn' }, '这次没进上下文')
              : null,
            entry.keep ? h('span', { className: 'umem-chip', 'data-kind': 'ok' }, '固定') : null,
            h('span', null, size + ' 字'),
            h('span', { style: { flex: 1 } }),
            h(
              'button',
              {
                className: 'umem-mini umem-pin',
                'data-on': entry.keep ? '1' : '0',
                title: '固定：预算不够时先保住这一条（写进文件是一个 <!-- keep --> 行）',
                onClick: function () {
                  editDoc(function (doc) {
                    const hit = entryAt(doc, index);
                    if (hit) hit.list[hit.at].keep = hit.list[hit.at].keep !== true;
                  });
                },
              },
              entry.keep ? '已固定' : '固定',
            ),
            h(
              'button',
              {
                className: 'umem-mini',
                onClick: function () {
                  editDoc(function (doc) {
                    const hit = entryAt(doc, index);
                    if (hit) hit.list.splice(hit.at, 1);
                  });
                },
              },
              '删除',
            ),
          ),
          h('textarea', {
            spellCheck: false,
            rows: Math.min(16, Math.max(2, lines)),
            value: entry.text || '',
            onChange: function (event) {
              const value = event.target.value;
              editDoc(function (doc) {
                const hit = entryAt(doc, index);
                if (hit) hit.list[hit.at].text = value;
              });
            },
          }),
        );
      };

      function entryArea() {
        if (staleHost) {
          return h(
            'div',
            { className: 'umem-stale' },
            h('div', { className: 'umem-stale-title' }, '记忆文件都在，只是面板比宿主新。'),
            h(
              'div',
              null,
              '浏览器里的面板已经是新版的按条编辑器，但 DeepSeek Harness 进程里跑的仍是旧版插件，' +
                '旧版读出来的数据没有「条目」结构，所以这里先显示原文、暂时不能按条编辑。' +
                '重启 DeepSeek Harness 之后就恢复正常；文件本身一个字节没动。',
            ),
            h('pre', { className: 'umem-raw' }, raws[active] || ''),
            h('div', { className: 'umem-stale-title' }, '目录：' + (dir || '（见 memory_suggest 的 dir）')),
          );
        }
        if (!activeDoc) {
          return h('div', { className: 'umem-center' }, h('div', null, '读取中…'));
        }
        const indexRef = { value: 0 };
        const cards = [];
        const preamble = activeDoc.preamble || [];
        preamble.forEach(function (entry) {
          cards.push(entryCard(entry, indexRef.value));
          indexRef.value += 1;
        });
        (activeDoc.groups || []).forEach(function (group, groupIndex) {
          const groupCards = [];
          (group.entries || []).forEach(function (entry) {
            groupCards.push(entryCard(entry, indexRef.value));
            indexRef.value += 1;
          });
          cards.push(
            h(
              'div',
              { key: 'group-' + groupIndex, className: 'umem-group' },
              h(
                'div',
                { className: 'umem-grouphead' },
                h('input', {
                  className: 'umem-gtitle',
                  spellCheck: false,
                  value: group.title || '',
                  placeholder: '组名（## 行）',
                  onChange: function (event) {
                    const value = event.target.value;
                    editDoc(function (doc) {
                      doc.groups[groupIndex].title = value;
                    });
                  },
                }),
                h(
                  'button',
                  {
                    className: 'umem-mini',
                    onClick: function () {
                      editDoc(function (doc) {
                        doc.groups.splice(groupIndex, 1);
                      });
                    },
                  },
                  '删掉这组',
                ),
              ),
              groupCards,
              h(
                'button',
                {
                  className: 'umem-mini',
                  onClick: function () {
                    editDoc(function (doc) {
                      doc.groups[groupIndex].entries.push(newEntry(doc.groups[groupIndex].entries));
                    });
                  },
                },
                '＋ 这一组再加一条',
              ),
            ),
          );
        });
        const total = sectionReport ? sectionReport.chars : null;
        const got = sectionReport ? sectionReport.injectedChars : null;
        const percent = total ? Math.round((got / total) * 100) : null;
        return h(
          'div',
          { className: 'umem-entries' },
          sectionReport && !isDirty
            ? h(
                'div',
                { className: 'umem-meter' },
                sectionReport.fitted === 'full'
                  ? '这一节 ' + sectionReport.entries.length + ' 条全部会进上下文（' + got + ' / ' + total + ' 字）'
                  : '这一节 ' + sectionReport.entries.length + ' 条里只有部分进上下文（' + got + ' / ' + total + ' 字，保留 ' + percent + '%）',
                h(
                  'div',
                  { className: 'umem-meterbar' },
                  h('div', {
                    className: 'umem-meterfill',
                    style: { width: Math.max(2, Math.min(100, percent || 0)) + '%' },
                  }),
                ),
              )
            : null,
          cards,
          h(
            'button',
            {
              className: 'umem-mini',
              style: { alignSelf: 'flex-start' },
              onClick: function () {
                editDoc(function (doc) {
                  const entries = [];
                  entries.push(newEntry(entries));
                  doc.groups.push({ title: '新的一组', entries: entries, sep: '\n\n' });
                });
              },
            },
            '＋ 新增一组',
          ),
        );
      }

      function settingsArea() {
        const apply = function (hidden, preset) {
          const next = { hidden: hidden.slice(), preset: preset, dot: ui.dot !== false, seaHidden: (ui.seaHidden || []).slice(), chips: (ui.chips || []).slice() };
          setUi(next);
          writeUi(next);
          setMessage(null);
        };
        // The red-dot switch is the one setting here that is not about tabs, so it
        // writes the whole object instead of going through `apply`.
        const setDot = function (on) {
          const next = { hidden: ui.hidden.slice(), preset: ui.preset, dot: on === true, seaHidden: (ui.seaHidden || []).slice(), chips: (ui.chips || []).slice() };
          setUi(next);
          writeUi(next);
          setMessage(null);
        };
        return h(
          'div',
          { className: 'umem-settings' },
          approvalBar(),deviceBar(true),
          h('div', { className: 'umem-sectitle' }, '提示'),
          h(
            'label',
            { className: 'umem-label' },
            h('input', {
              type: 'checkbox',
              checked: ui.dot !== false,
              onChange: function (event) {
                setDot(event.target.checked);
              },
            }),
            '待确认区有未处理的建议时，左侧「多级记忆」图标显示红点',
          ),
          h(
            'div',
            { className: 'umem-msg' },
            '红点只说明「待确认区里有东西在等你决定」：它不写记忆、不进上下文，也不通知 AI。关掉它只是不再提醒，建议本身还在待确认区。颜色跟随主题（深色主题下是浅色点），不一定是红色。',
          ),
          h('div', { className: 'umem-sectitle' }, '预设'),
          h(
            'div',
            { className: 'umem-row' },
            PRESETS.map(function (preset) {
              return h(
                'button',
                {
                  key: preset.id,
                  className: 'umem-btn',
                  'data-on': ui.preset === preset.id ? '1' : '0',
                  onClick: function () {
                    apply(preset.hidden, preset.id);
                  },
                },
                preset.title,
              );
            }),
          ),
          h(
            'div',
            { className: 'umem-msg' },
            '预设只是把下面的勾选一次填好；勾完还可以单独改，改过就记为「自定义」。',
          ),
          h('div', { className: 'umem-sectitle' }, '注入层级'),
          h(
            'div',
            { className: 'umem-msg' },
            '常驻＝整段进上下文（默认）；索引＝只出现一行「标题 + 首句 + 文件名」，AI 需要时用 memory_read 取全文；手动＝完全不进上下文，只在索引里点名。索引与手动都不占 6000 字的预算。',
          ),
          FILES.map(function (entry) {
            const value = tiers[entry.file] || 'always';
            return h(
              'label',
              { key: 'tier-' + entry.file, className: 'umem-label' },
              entry.title,
              h(
                'select',
                {
                  className: 'umem-chip-select',
                  value: value,
                  disabled: status !== 'ready',
                  onChange: function (event) {
                    void setTier(entry.file, event.target.value);
                  },
                },
                h('option', { value: 'always' }, '常驻'),
                h('option', { value: 'index' }, '索引'),
                h('option', { value: 'manual' }, '手动'),
              ),
              h('span', { className: 'umem-sub' }, entry.file),
            );
          }),
          h('div', { className: 'umem-sectitle' }, '标签页'),
          TABS.map(function (entry) {
            const locked = entry.file === SETTINGS_KEY;
            const shown = locked || ui.hidden.indexOf(entry.file) < 0;
            return h(
              'label',
              { key: entry.file, className: 'umem-label' },
              h('input', {
                type: 'checkbox',
                checked: shown,
                disabled: locked,
                onChange: function (event) {
                  const nextHidden = ui.hidden.filter(function (file) {
                    return file !== entry.file;
                  });
                  if (!event.target.checked) nextHidden.push(entry.file);
                  apply(nextHidden, 'custom');
                },
              }),
              entry.title,
              h('span', { className: 'umem-sub' }, locked ? '（永远可见）' : entry.file),
            );
          }),
          h(
            'div',
            { className: 'umem-msg' },
            '隐藏只影响面板看不看得到，不影响注入：藏起来的记忆照样每轮都会进上下文。要让它真的不整段注入，用上面「注入层级」把它改成索引或手动。',
          ),
          h('div', { className: 'umem-sectitle' }, '记忆海'),
          ['工作流', '目标'].map(function (label) {
            return h(
              'label',
              { key: 'sea-' + label, className: 'umem-label' },
              h('input', {
                type: 'checkbox',
                checked: (ui.seaHidden || []).indexOf(label) < 0,
                onChange: function (event) {
                  setSeaLabel(label, event.target.checked);
                },
              }),
              '记忆海里显示' + label,
            );
          }),
          h(
            'div',
            { className: 'umem-msg' },
            '这里只管记忆海里那两片星画不画；工作流和目标本身还在，编辑页也没少。默认都显示。',
          ),
          h('div', { className: 'umem-sectitle' }, '会话输入框'),
          [
            ['workflow', '工作流按钮'],
            ['goal', '短期目标按钮'],
            ['device', '本机设备按钮'],
          ].map(function (pair) {
            return h(
              'label',
              { key: 'chip-' + pair[0], className: 'umem-label' },
              h('input', {
                type: 'checkbox',
                checked: (ui.chips || []).indexOf(pair[0]) < 0,
                onChange: function (event) {
                  setChip(pair[0], event.target.checked);
                },
              }),
              '显示' + pair[1],
            );
          }),
          h(
            'div',
            { className: 'umem-msg' },
            '收起只是输入框旁不再显示那个按钮；这个会话选的工作流、目标及设备照旧生效，注入不变。默认都显示。',
          ),

          h(
            'div',
            { className: 'umem-arch' },
            '设置存在浏览器 localStorage（' + UI_KEY + '），不写记忆目录，也不进上下文，换台机器就回到默认。',
          ),
        );
      }

      return h(
        'div',
        { className: 'umem-root', 'data-ui': '1.0.0' },
        style,
        renderOverlay(
          seaOpen
            ? h(MemorySea, {
                onSavePoint: savePoint,
                docs: docs,
                workflows: modes.workflows,
                goals: modes.goals,
                hiddenLabels: ui.seaHidden,
                onToggleLabel: setSeaLabel,
                onClose: function () {
                  setSeaOpen(false);
                },
              })
            : null,
        ),
        h(
          'div',
          { className: 'umem-head' },
          h('div', { className: 'umem-title' },
            lineIcon('M2 8l10-5 10 5-10 5ZM2 12l10 5 10-5M2 16l10 5 10-5', 24), '多级记忆'),
          h(
            'div',
            { className: 'umem-sub' },
            h('span', { title: dir }, '文件位置：' + (dir || '（未知）')),
              (report
                ? '整块注入 ' + report.injectedChars + ' / ' + report.totalChars + ' 字（保留 ' +
                  (report.totalChars ? Math.round((report.injectedChars / report.totalChars) * 100) : 100) +
                  '%，预算 ' + report.budget + ' 字）'
                : ''),
          ),
          h(
            'div',
            { className: 'umem-switch' },
            h(
              'button',
              {
                className: 'umem-btn',
                disabled: capture === null || captureBusy,
                onClick: function () {
                  if (capture === null) return;
                  void flipCapture(!capture.on);
                },
              },
              h('span', {
                className: 'umem-dot',
                style: capture && capture.on ? { background: 'var(--dsw-alias-state-success-primary)' } : null,
              }),
              '自动提议提醒：' + (capture === null ? '读取中…' : capture.on ? '已开启' : '已关闭'),
            ),
            h(
              'div',
              { className: 'umem-switch-note' },
              capture && capture.source === 'config'
                ? '当前状态来自插件配置（autoCapture）。点击开关后，以面板设置为准。'
                : '这项开关控制是否提醒 AI 提议，写入方式由记忆审批决定。',
            ),
            h(
              'button',
              {
                className: 'umem-btn',
                disabled: previewBusy,
                onClick: function () {
                  void togglePreview();
                },
              },
              previewBusy ? '读取中…' : preview ? '收起预览' : '预览注入',
            ),
            h(
              'button',
              {
                className: 'umem-btn umem-launch',
                disabled: status !== 'ready',
                onClick: function () {
                  setSeaOpen(true);
                },
              },
              lineIcon('M3 16l6-9 6 6 6-9M2 16h2m4-9h2m4 6h2m4-9h2M17 17v5m-2.5-2.5h5'),
              '记忆海',
            ),
          ),
        ),
        preview
          ? h(
              'div',
              { className: 'umem-previewwrap' },
              h(
                'div',
                { className: 'umem-previewbar' },
                '下面就是模型此刻会读到的文本，原样显示；打开预览不写任何文件。',
              ),
              preview.device?cxNote('设备 · '+(preview.device.selected.deviceName||preview.device.reason)+'　环境层级 · '+({always:'常驻',index:'索引',manual:'手动'}[preview.tier]||'常驻')+'　长期预算 · '+(preview.report?.injectedChars??0)+' / '+preview.budget+' 字符　未纳入 '+preview.dropped+' 条'):null,
              [preview.workflow,preview.goal].filter(Boolean).map((text,i)=>h('pre',{key:i,className:'umem-preview'},text)),
              h('pre', { className: 'umem-preview' }, preview.text || '（空：没有可注入的记忆）'),
              preview.index
                ? h(
                    'div',
                    null,
                    h('div', { className: 'umem-previewbar' }, '记忆索引（另一段，独立预算 900 字；不占上面的 6000）：'),
                    h('pre', { className: 'umem-preview' }, preview.index),
                  )
                : null,
              preview.temp
                ? h(
                    'div',
                    null,
                    h(
                      'div',
                      { className: 'umem-previewbar' },
                      '临时记忆（单独一段、独立预算 ' + preview.tempBudget + ' 字）：',
                    ),
                    h('pre', { className: 'umem-preview' }, preview.temp),
                  )
                : null,
            )
          : null,
        h(
          'div',
          { className: 'umem-workspace' },
          h(
            'div',
            { className: 'umem-tabs' },
            visibleTabs.map(function (entry) {
              const pseudo =
                entry.file === PENDING_KEY ||
                entry.file === TEMP_KEY ||
                entry.file === WORKFLOW_KEY ||
                entry.file === GOAL_KEY ||
                entry.file === SKILL_KEY ||
                entry.file === SETTINGS_KEY;
              const entryDirty = pseudo ? false : docSignature(docs[entry.file]) !== (savedDocs[entry.file] || '');
              const badge =
                entry.file === PENDING_KEY ? waiting : entry.file === TEMP_KEY ? tempOpen : 0;
              const section = report && Array.isArray(report.sections)
                ? report.sections.find(function (item) { return item.file === entry.file; })
                : null;
              const cut = section && section.fitted !== 'full' ? section : null;
              return h(
                'button',
                {
                  key: entry.file,
                  className: 'umem-tab',
                  'data-on': entry.file === active ? '1' : '0',
                  'aria-pressed': entry.file === active,
                  'data-break': entry.file === TEMP_KEY || entry.file === PENDING_KEY ? '1' : '0',
                  onClick: function () {
                    setActive(entry.file);
                    writeActiveTab(entry.file);
                    setMessage(null);
                    if (entry.file === PENDING_KEY) void loadSuggestions();
                    if (entry.file === TEMP_KEY) void loadTemp();
                    if (entry.file === WORKFLOW_KEY || entry.file === GOAL_KEY) void loadModes();
                  },
                },
                lineIcon(tabPaths[TABS.indexOf(entry)]),
                entry.title,
                entryDirty ? h('span', { className: 'umem-dot' }) : null,
                cut
                  ? h(
                      'span',
                      {
                        className: 'umem-cut',
                        title:
                          '这一节有 ' +
                          (section.fitted === 'dropped' ? '全部' : '部分') +
                          '条目这次没有进上下文，点开看是哪几条',
                      },
                      '!',
                    )
                  : null,
                badge > 0 ? h('span', { className: 'umem-count' }, badge) : null,
              );
            }),
          ),
          h(
            'div',
            { className: 'umem-hintbar' },
            isPseudo || !activeDoc
              ? h('strong', null, current.title)
              : h('input', {
                  className: 'umem-gtitle',
                  'aria-label': '文件标题',
                  title: '编辑文件标题（不注入给 AI）',
                  spellCheck: false,
                  value: activeDoc.title || '',
                  placeholder: '文件标题（# 行，不注入给 AI）',
                  onChange: function (event) {
                    const value = event.target.value;
                    editDoc(function (doc) {
                      doc.title = value;
                    });
                  },
                }),
            h('span', null, current.hint),
            isPseudo ? null : h('code', null, current.file),
          ),
          h(
            'div',
            { className: 'umem-body', 'data-flat': isPseudo ? '1' : '0','data-context':isPending||active===ENV_FILE?'1':'0' },
            active===ENV_FILE?deviceBar(false):null,
            isPending?approvalBar():null,
            isSkill?h(SkillCatalog,{sid,key:sid}):active===ENV_FILE&&device&&!editing?cxNote('当前没有选中设备。请从编辑档案中选择，或新增设备。'):
            isPending
              ? waitingArea()
              : isTemp
                ? tempArea()
                : isWorkflow
                  ? modeArea('workflow')
                  : isGoal
                    ? modeArea('goal')
                    : isSettings
                      ? settingsArea()
                      : entryArea(),
          ),
          h(
            'div',
            { className: 'umem-foot' },
            isPseudo
              ? h(
                  'button',
                  {
                    className: 'umem-btn',
                    onClick: function () {
                      if(isSkill) window.dispatchEvent(new Event('umem-catalog'));
                      else if(isSettings) void sync(editing);
                      else if (isTemp) void loadTemp();
                      else if (isWorkflow || isGoal) void loadModes();
                      else void loadSuggestions();
                    },
                  },
                  '刷新',
                )
              : h(
                  'button',
                  {
                    className: 'umem-btn',
                    disabled: !isDirty || saving,
                    onClick: function () {
                      void save();
                    },
                  },
                  saving ? '保存中…' : isDirty ? '保存这一节' : '没有改动',
                ),
            isPseudo
              ? null
              : h(
                  'button',
                  {
                    className: 'umem-btn',
                    disabled: !dirty,
                    onClick: function () {
                      const next = {};
                      FILES.forEach(function (entry) {
                        const snapshot = savedDocs[entry.file];
                        if (typeof snapshot === 'string' && snapshot !== '') {
                          next[entry.file] = JSON.parse(snapshot);
                        }
                      });
                      setDocs(next);
                      setMessage({ kind: 'ok', text: '已放弃全部未保存的改动。' });
                    },
                  },
                  '放弃改动',
                ),
            h(
              'span',
              { className: 'umem-msg', 'data-kind': message ? message.kind : '' },
              message
                ? message.text
                : isPending
                  ? '人工核查的提议可在通知送达前撤销采纳。自动写入后若原文未再修改，可在最近记录中撤回。'
                  : isSkill ? '未推荐的技能仍按宿主规则可用。推荐不授权执行操作。'
                  : isTemp
                    ? '临时记忆有自己的预算（默认 1200 字符），不吃长期记忆的额度。只在被明确要求时才新增；标成完成的条目立刻从注入里消失——「完成即清理」，数据留在这里可恢复。'
                    : isWorkflow
                      ? '工作流有默认：没单独选过的会话都跟随它，选择气泡里选「关闭」可以关掉默认。改完不用重启，选过的会话下一步就用新正文。'
                      : isGoal
                        ? '短期目标没有默认，也不沿用上一次：没选目标的会话不会带任何目标。改完不用重启，选过的会话下一步就用新正文。'
                        : isSettings
                        ? '隐藏标签和气泡只影响显示，设备和注入层级会影响模型收到的内容。'
                        : '每条是一个条目：整条进上下文，或整条不进。标了「固定」的条目在预算不够时优先保留；手改文件时在条目上一行写 <!-- keep --> 也一样。保存后立即生效，无需重启。',
            ),
          ),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const disposers = [];
        const pickStyle=document.createElement('style');pickStyle.textContent=CHIP_STYLE;document.head.appendChild(pickStyle);disposers.push(()=>pickStyle.remove());
        const own = function (result) {
          if (typeof result === 'function') disposers.push(result);
        };
        own(
          ctx.slots.inject('main', function () {
            return ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel);
          }),
        );
        own(
          ctx.slots.inject('sidebar.panellist', function () {
            return ctx.slots.register(
              { name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: '多级记忆' },
              Icon,
            );
          }),
        );
        // Right-sidebar tab, registered the same way dsh-skill-pin does it: the
        // tab body is the `sidebar.right.pane.tab` slot keyed by the same id,
        // registered inside this inject scope (so the slot props include the
        // session's sessionId).
        if (typeof ctx.inject === 'function') ctx.inject(['sidebarRightTabs'], function (injected) {
          const tabs = injected.sidebarRightTabs;
          if (tabs === undefined || typeof tabs.register !== 'function') return;
          own(
            tabs.register({
              id: SIDEBAR_SKILL_ID,
              kind: SIDEBAR_SKILL_ID,
              title: function () { return '技能推荐'; },
              guide: [
                {
                  order: 61,
                  title: function () { return '技能推荐'; },
                  description: function () { return '标记你自己的技能为「本轮可用」，让 AI 知道可以加载'; },
                  icon: SkillTabIcon,
                },
              ],
            }),
          );
          own(
            injected.slots.inject('sidebar.right.pane.tab', function () {
              return injected.slots.register({ name: 'sidebar.right.pane.tab', key: SIDEBAR_SKILL_ID }, SkillTab);
            }),
          );
          own(
            injected.slots.inject('sidebar.right.pane.tab.title', function () {
              return injected.slots.register({ name: 'sidebar.right.pane.tab.title', key: SIDEBAR_SKILL_ID }, SkillTabTitle);
            }),
          );
        });
        // The two session chips. `conversation.input.left` is the compact control
        // strip on the composer's tool row (session-scoped), which is exactly where
        // a per-conversation choice belongs — the agent-preset seat is new-session
        // only, so it cannot carry these.
        own(
          ctx.slots.inject('conversation.input.left', function () {
            return ctx.slots.register(
              { name: 'conversation.input.left', id: WORKFLOW_CHIP_ID, order: WORKFLOW_CHIP_ORDER },
              function WorkflowChip(props) {
                return h(ModeChip, { sessionId: props.sessionId, kind: 'workflow' });
              },
            );
          }),
        );
        own(
          ctx.slots.inject('conversation.input.left', function () {
            return ctx.slots.register(
              { name: 'conversation.input.left', id: GOAL_CHIP_ID, order: GOAL_CHIP_ORDER },
              function GoalChip(props) {
                return h(ModeChip, { sessionId: props.sessionId, kind: 'goal' });
              },
            );
          }),
        );
        own(ctx.slots.inject('conversation.input.left',()=>ctx.slots.register({name:'conversation.input.left',id:'user-memory-device',order:23},function DeviceChip(props){return h(ModeChip,{sessionId:props.sessionId,kind:'device'})})));
        // 第三个 chip：当前步骤。没有状态时它自己返回 null，不占位。
        own(
          ctx.slots.inject('conversation.input.left', function () {
            return ctx.slots.register(
              { name: 'conversation.input.left', id: STEP_CHIP_ID, order: STEP_CHIP_ORDER },
              function StepNowChip(props) {
                return h(StepChip, { sessionId: props.sessionId });
              },
            );
          }),
        );
        return function () {
          for (const dispose of disposers) {
            if (typeof dispose === 'function') dispose();
          }
        };
      },
    };
  },
});
