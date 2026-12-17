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
              ? parsed.chips.filter((value) => value === 'workflow' || value === 'goal')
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
      { file: 'rules-must.md', title: '必须遵守', hint: '硬性要求，AI 按字面执行' },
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
      { file: PENDING_KEY, title: '待确认', hint: 'AI 提议，用户点「采纳」才会写进记忆；采纳后到 AI 下一轮开跑之前可以撤销' },
      { file: SETTINGS_KEY, title: '设置', hint: '标签页显隐与预设。只改变面板看不看得到，不影响注入——藏起来的记忆照样会进上下文' },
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

    const CSS = [
      '.umem-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);}',
      '.umem-head{padding:18px 24px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);}',
      '.umem-title{font-size:16px;font-weight:600;margin:0 0 4px;}',
      '.umem-sub{font-size:12px;color:var(--dsw-alias-label-tertiary);word-break:break-all;}',
      '.umem-tabs{display:flex;gap:6px;flex-wrap:wrap;padding:12px 24px 0;}',
      '.umem-tab{border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;padding:6px 12px;border-radius:8px;cursor:pointer;font-family:inherit;}',
      '.umem-tab:hover{background:var(--dsw-alias-interactive-hover);}',
      '.umem-tab[data-on="1"]{background:var(--dsw-alias-interactive-selected);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1);}',
      '.umem-dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);margin-left:6px;vertical-align:middle;}',
      '.umem-cut{display:inline-flex;align-items:center;justify-content:center;min-width:14px;height:14px;border-radius:7px;background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-bg-base);font-size:10px;font-weight:700;margin-left:4px;line-height:1;}',
      '.umem-iconwrap{position:relative;display:inline-flex;align-items:center;justify-content:center;}',
      '.umem-badge{position:absolute;top:-2px;right:-3px;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-primary,#fff);box-shadow:0 0 0 1.5px var(--dsw-alias-bg-base);pointer-events:none;}',
      '.umem-hintbar{padding:8px 24px 0;font-size:12px;color:var(--dsw-alias-label-tertiary);}',
      '.umem-body{flex:1;min-height:0;padding:10px 24px;display:flex;}',
      '.umem-editor{flex:1;min-height:0;width:100%;box-sizing:border-box;resize:none;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:12px 14px;font-family:ui-monospace,Consolas,"Courier New",monospace;font-size:13px;line-height:1.65;}',
      '.umem-editor:focus{outline:none;border-color:var(--dsw-alias-brand-primary);}',
      '.umem-entries{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;padding-bottom:8px;}',
      '.umem-group{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:8px;background:var(--dsw-alias-bg-layer-1);}',
      '.umem-grouphead{display:flex;gap:8px;align-items:center;}',
      '.umem-gtitle{flex:1;font-weight:600;font-size:13px;background:transparent;border:none;color:inherit;padding:2px 4px;border-radius:6px;font-family:inherit;}',
      '.umem-gtitle:focus{outline:1px solid var(--dsw-alias-brand-primary);}',
      '.umem-entry{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 8px;background:var(--dsw-alias-bg-base);}',
      '.umem-entry[data-fit="dropped"]{border-color:var(--dsw-alias-state-warn-primary);}',
      '.umem-entry[data-fit="partial"]{border-color:var(--dsw-alias-state-warn-primary);}',
      '.umem-entryhead{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--dsw-alias-label-tertiary);margin-bottom:2px;}',
      '.umem-entry textarea{width:100%;box-sizing:border-box;border:none;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1.55;resize:vertical;min-height:34px;padding:0;}',
      '.umem-entry textarea:focus{outline:none;}',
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
      '.umem-btn{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 16px;font-size:13px;font-family:inherit;cursor:pointer;background:var(--dsw-specific-button-secondary-fill);color:var(--dsw-alias-label-primary);}',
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
      '.umem-switch{display:flex;align-items:flex-start;gap:10px;margin-top:10px;padding-top:10px;border-top:1px dashed var(--dsw-alias-border-l1);}',
      '.umem-switch .umem-btn{flex:none;}',
      '.umem-switch-note{font-size:12px;line-height:1.7;color:var(--dsw-alias-label-tertiary);}',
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
      // 记忆海：一块自己的夜空。这是全屏浮层，不跟 DSH 主题走——深底才能
      // 分出星点的远近明暗；面板其余部分仍然用主题 token，不受影响。
      '.umem-sea{position:fixed;inset:0;z-index:2147483000;background:#05060b;color:#cfd6e4;overflow:hidden;}',
      '.umem-sea canvas{position:absolute;inset:0;width:100%;height:100%;display:block;cursor:default;touch-action:none;}',
      '.umem-seatop{position:absolute;top:18px;left:20px;max-width:440px;pointer-events:none;}',
      '.umem-seatop h2{margin:0 0 4px;font-size:16px;font-weight:600;letter-spacing:.14em;color:#9fc1ff;}',
      '.umem-seasub{font-size:12px;color:#6d7891;line-height:1.6;}',
      '.umem-seastats{margin-top:8px;display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:#8e9ab5;}',
      '.umem-seastats b{color:#dbe6ff;font-weight:600;}',
      '.umem-seaclose{position:absolute;top:56px;right:26px;border:1px solid rgba(120,160,255,.25);background:rgba(10,13,22,.72);color:#b8c9ee;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer;font-family:inherit;}',
      '.umem-seaclose:hover{background:rgba(120,160,255,.2);color:#fff;}',
      '.umem-sealegend{position:absolute;left:20px;bottom:18px;display:flex;gap:6px;flex-wrap:wrap;max-width:62vw;}',
      '.umem-seachip{display:inline-flex;align-items:center;gap:6px;border:1px solid rgba(120,160,255,.18);background:rgba(10,13,22,.72);color:#9aa6c2;border-radius:999px;padding:3px 10px;font-size:11.5px;cursor:pointer;font-family:inherit;}',
      '.umem-seachip[data-on="1"]{color:#e8eeff;border-color:rgba(120,160,255,.5);}',
      '.umem-seachip[data-on="0"]{opacity:.45;}',
      '.umem-seadot{width:7px;height:7px;border-radius:50%;}',
      '.umem-seacount{color:#6d7891;}',
      '.umem-seahint{position:absolute;left:50%;bottom:16px;transform:translateX(-50%);font-size:12px;color:#4d566d;pointer-events:none;white-space:nowrap;}',
      '.umem-seacard{position:absolute;right:20px;top:100px;bottom:64px;width:320px;display:flex;flex-direction:column;border:1px solid rgba(120,160,255,.18);background:rgba(10,13,22,.86);border-radius:12px;padding:14px;box-sizing:border-box;}',
      '.umem-seakind{font-size:11px;letter-spacing:.08em;color:#6d7891;}',
      '.umem-seatext{margin:8px 0 0;font-size:13.5px;line-height:1.7;color:#e8eeff;white-space:pre-wrap;word-break:break-word;overflow:auto;flex:1;}',
      '.umem-seameta{margin-top:10px;display:flex;gap:10px;flex-wrap:wrap;color:#7f8aa5;font-size:12px;}',
      '.umem-seabad{position:absolute;inset:0;display:grid;place-items:center;color:#ff9a9a;font-size:13px;pointer-events:none;}',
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
        body: JSON.stringify(Object.assign({ action: action }, extra || {})),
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
    const GRAPH_GAP_X = 18;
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

    function stepLayout(nodes) {
      const known = {};
      nodes.forEach(function (node) { known[node.id] = true; });
      const edges = [];
      nodes.forEach(function (node, index) {
        const targets = node.next.length > 0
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
      const outCount = {};
      edges.forEach(function (edge) {
        if (edge.end || edge.broken) return;
        outCount[edge.from] = (outCount[edge.from] || 0) + 1;
      });
      edges.forEach(function (edge) {
        edge.warn = !edge.end && !edge.broken && String(edge.when || '').trim() === '' && (outCount[edge.from] || 0) > 1;
      });
      // 层次 = 最长路。环里的边照样记着，只是不再抬高层次——它会被画成
      // 右边那条虚线回边，正是「做完 4a 回到 2b」想要的样子。
      const layer = {};
      nodes.forEach(function (node) { layer[node.id] = 0; });
      for (let pass = 0; pass <= nodes.length; pass += 1) {
        let changed = false;
        edges.forEach(function (edge) {
          if (edge.broken || edge.end) return;
          const want = layer[edge.from] + 1;
          if (want > layer[edge.to] && want <= nodes.length) {
            layer[edge.to] = want;
            changed = true;
          }
        });
        if (!changed) break;
      }
      const rows = {};
      let broken = {};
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
      const back = edges.some(function (edge) {
        return !edge.broken && !edge.end && layer[edge.to] <= layer[edge.from];
      });
      return {
        nodes: placed,
        edges: edges,
        broken: broken,
        width: GRAPH_PAD * 2 + levels.length * (GRAPH_NODE_W + GRAPH_GAP_X) - GRAPH_GAP_X,
        height: GRAPH_PAD * 2 + widest * (GRAPH_NODE_H + GRAPH_GAP_Y) - GRAPH_GAP_Y + (back ? 34 : 0),
      };
    }

    function clipTitle(title, max) {
      const chars = Array.from(title);
      return chars.length > max ? chars.slice(0, max).join('') + '…' : title;
    }

    function StepGraph(props) {
      // 缩放是这张图的观看方式，不进 markdown、也不进 modes.json：刷新或换会话
      // 回到 100%，图本身永远由文本现算。
      const [zoom, setZoom] = useState(1);
      const wrapRef = useRef(null);
      const nodes = stepNodes(props.text);
      // 空详情也要在编辑表单里留个「加一步」的入口，所以 onAdd 在就不早退。
      if (nodes.length === 0 && !props.onAdd) return null;
      const picked = typeof props.picked === 'string' ? props.picked : '';
      const layout = nodes.length === 0
        ? { nodes: [], edges: [], broken: {}, width: 0, height: 0 }
        : stepLayout(nodes);
      const applyZoom = function (next) {
        const clamped = Math.min(2, Math.max(0.35, next));
        setZoom(Math.round(clamped * 100) / 100);
      };
      const fitZoom = function () {
        const wrap = wrapRef.current;
        if (wrap === null || wrap.clientWidth === 0 || layout.width === 0) return;
        applyZoom((wrap.clientWidth - 4) / layout.width);
      };
      const byId = {};
      layout.nodes.forEach(function (item) { byId[item.id] = item; });
      const paths = layout.edges.map(function (edge, index) {
        if (edge.broken || edge.end) return null;
        const from = byId[edge.from];
        const to = byId[edge.to];
        if (from === undefined || to === undefined) return null;
        const isBack = to.layer <= from.layer;
        let d;
        if (isBack) {
          // 回边从底部走线带绕：源节点下边出去、下到带里、横到目标列、顶进目标下边。
          const ry = layout.height - 8;
          const sx = from.x + GRAPH_NODE_W / 2;
          const tx = to.x + GRAPH_NODE_W / 2;
          d = 'M' + sx + ',' + (from.y + GRAPH_NODE_H) + ' V' + ry + ' H' + tx + ' V' + (to.y + GRAPH_NODE_H);
        } else {
          // 横向走线：右边出、左边进，控制点都沿水平方向拉。
          const x1 = from.x + GRAPH_NODE_W;
          const y1 = from.y + GRAPH_NODE_H / 2;
          const x2 = to.x;
          const y2 = to.y + GRAPH_NODE_H / 2;
          const mid = Math.max(18, (x2 - x1) / 2);
          d = 'M' + x1 + ',' + y1 + ' C' + (x1 + mid) + ',' + y1 + ' ' + (x2 - mid) + ',' + y2 + ' ' + x2 + ',' + y2;
        }
        const seled = props.edge && props.edge.from === edge.from && props.edge.to === edge.to;
        const pick = function (event) {
          if (event && event.stopPropagation) event.stopPropagation();
          if (props.onPickEdge) props.onPickEdge({ from: edge.from, to: edge.to });
        };
        return [
          h('path', {
            key: 'ge' + index,
            className: 'umem-gedge',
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
            transform: 'translate(' + item.x + ',' + item.y + ')',
            'data-picked': item.id === picked ? '1' : '0',
            'data-broken': layout.broken[item.id] ? '1' : '0',
            onClick: function () { if (props.onPick) props.onPick(item.id); },
          },
          h('rect', { className: 'umem-gbox', width: GRAPH_NODE_W, height: GRAPH_NODE_H, rx: 8 }),
          h('text', { className: 'umem-gid', x: 10, y: 21 }, item.id),
          h('text', { className: 'umem-gtitle', x: 10, y: 40 }, clipTitle(node.title.replace(item.id, '').trim() || node.title, 12)),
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

    function ModeChip(props) {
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

    // ---- 记忆海（只读展示） -------------------------------------------------
    // 把五个记忆文件 + 临时记忆摊成一片能旋转、能缩放的星海。它只读 `docs`
    // 与 tempLoad 的结果：不写记忆文件、不参与注入、也不给模型看。数据全在
    // 客户端算，宿主端一个字节都不用改。参考 asdfd3/3d-memory-sea 的观感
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
      const centers = SEA_FILES.map(function (meta, index) {
        const angle = (index / SEA_FILES.length) * Math.PI * 2 + 0.4;
        return { x: Math.cos(angle) * 300, y: Math.sin(index * 1.7) * 90, z: Math.sin(angle) * 300 };
      });
      const add = function (meta, center, id, raw, where, kind, chain) {
        const text = seaText(raw);
        if (text === '') return;
        const h1 = seaHash(id + ':x');
        const h2 = seaHash(id + ':y');
        const h3 = seaHash(id + ':z');
        const u = h1 * 2 - 1;
        const phi = h2 * Math.PI * 2;
        const radius = Math.cbrt(h3) * 105;
        const ring = Math.sqrt(Math.max(0, 1 - u * u));
        points.push({
          id: id,
          text: text,
          tokens: seaTokens(text),
          color: meta.color,
          label: meta.label,
          where: where,
          kind: kind || 'memory',
          chain: Array.isArray(chain) ? chain : [],
          weight: Math.max(0.5, Math.min(1.6, 0.4 + text.length / 220)),
          x: center.x + Math.cos(phi) * ring * radius,
          y: center.y + u * radius,
          z: center.z + Math.sin(phi) * ring * radius,
        });
      };
      SEA_FILES.forEach(function (meta, index) {
        const doc = docs && docs[meta.file];
        if (!doc) return;
        const where = doc.title || meta.label;
        let k = 0;
        (doc.preamble || []).forEach(function (entry) {
          add(meta, centers[index], meta.file + '#p' + k, entry && entry.text, where);
          k += 1;
        });
        (doc.groups || []).forEach(function (group, gi) {
          const name = group && typeof group.name === 'string' && group.name ? group.name : '';
          (group.entries || []).forEach(function (entry) {
            add(meta, centers[index], meta.file + '#' + gi + '#' + k, entry && entry.text, name || where);
            k += 1;
          });
        });
      });
      // 临时记忆是「此刻的活跃工作集」，单独一小团放在中间偏上，不混进长期记忆。
      const tempCenter = { x: 0, y: 190, z: 0 };
      (temps || []).forEach(function (item, k) {
        add(SEA_TEMP, tempCenter, 'tmp#' + (item.id || k), (item.title || '') + '\n' + (item.body || ''), '临时记忆', 'temp');
      });
      // 工作流：每条工作流一个簇心，摆在上半圈；每个步骤是簇内一颗点。
      // 还没拆出详情（没有 file）的工作流，就把整段正文当成一颗点。
      const flowList = Array.isArray(flows) ? flows : [];
      flowList.forEach(function (flow, fi) {
        if (!flow) return;
        const angle = (fi / Math.max(1, flowList.length)) * Math.PI * 2 + 0.9;
        const center = { x: Math.cos(angle) * 340, y: -170 + Math.sin(fi * 1.3) * 40, z: Math.sin(angle) * 340 };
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
      const goalCenter = { x: 0, y: 245, z: 0 };
      (Array.isArray(goals) ? goals : []).forEach(function (goal, gi) {
        if (!goal) return;
        add(SEA_GOAL, goalCenter, 'goal#' + gi, String(goal.name || '') + (goal.body ? '\n' + goal.body : ''), '短期目标', 'goal');
      });
      // 技能：宿主暴露的能力目录。单独摆一小团，不参与关键词连边——技能描述
      // 天然和一堆记忆共享词，连起来会把整片海糊住。
      const skillList = Array.isArray(skills) ? skills : [];
      const skillCenter = { x: 0, y: -300, z: 0 };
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
      const [hidden, setHidden] = useState({});
      const [noCanvas, setNoCanvas] = useState(false);
      const wrapRef = useRef(null);
      const canvasRef = useRef(null);
      const rotRef = useRef({ yaw: 0.55, pitch: -0.22 });
      const zoomRef = useRef(1);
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
        const glow = ctx.createRadialGradient(width * 0.5, height * 0.45, 40, width * 0.5, height * 0.45, Math.max(width, height) * 0.75);
        glow.addColorStop(0, '#0a0f1e');
        glow.addColorStop(1, '#05060b');
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, width, height);

        const rot = rotRef.current;
        const zoom = zoomRef.current;
        const pan = panRef.current;
        const cosYaw = Math.cos(rot.yaw);
        const sinYaw = Math.sin(rot.yaw);
        const cosPitch = Math.cos(rot.pitch);
        const sinPitch = Math.sin(rot.pitch);
        const focal = 1000;
        const centerX = width / 2;
        const centerY = height / 2;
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
            x: centerX + pan.x + x1 * scale * zoom,
            y: centerY + pan.y + y1 * scale * zoom,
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

        // 缩得太小时不画���点：同一类的星先聚成一颗，旁边写分类名和数量。
        // 这样退远看是「几片记忆」，凑近才是一颗颗条目。
        const lod = zoom < 0.8 ? 'cluster' : zoom < 1.15 ? 'dot' : 'label';
        if (lod === 'cluster') {
          const groups = new Map();
          for (const item of visible) {
            const key = item.point.label;
            let group = groups.get(key);
            if (!group) {
              group = { label: key, color: item.point.color, x: 0, y: 0, n: 0 };
              groups.set(key, group);
            }
            group.x += item.x;
            group.y += item.y;
            group.n += 1;
          }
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

        for (const edge of edges) {
          const from = position.get(points[edge.i].id);
          const to = position.get(points[edge.j].id);
          if (!from || !to) continue;
          const active = points[edge.i].id === selected || points[edge.j].id === selected;
          if (edge.kind === 'flow') {
            // 「下一步」是顺序，不是联想：实一点的线 + 箭头，让人一眼看出链条走向。
            ctx.strokeStyle = active ? 'rgba(160,225,255,0.95)' : 'rgba(126,196,228,0.42)';
            ctx.lineWidth = 1.2;
          } else {
            // 关键词线只做“隐约的连接提示”，不抢星点的注意力。
            ctx.strokeStyle = active ? 'rgba(159,193,255,0.5)' : 'rgba(120,150,220,' + (0.02 + edge.score * 0.1).toFixed(3) + ')';
            ctx.lineWidth = 1;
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

        for (const item of visible) {
          const point = item.point;
          // 统一的小点：大小不再随文本长度放大，只随深度轻微变化。
          const radius = Math.max(0.7, 1.9 * item.scale * Math.sqrt(zoom));
          const picked = point.id === selected;
          ctx.globalAlpha = picked ? 0.16 : 0.05;
          ctx.beginPath();
          ctx.arc(item.x, item.y, radius * (picked ? 4.6 : 2.2), 0, Math.PI * 2);
          ctx.fillStyle = point.color;
          ctx.fill();
          ctx.globalAlpha = Math.min(0.9, 0.4 + item.scale * 0.4);
          ctx.beginPath();
          ctx.arc(item.x, item.y, radius, 0, Math.PI * 2);
          ctx.fillStyle = point.color;
          ctx.fill();
          ctx.globalAlpha = 1;
          if (picked) {
            ctx.beginPath();
            ctx.arc(item.x, item.y, radius + 4, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(232,238,255,0.85)';
            ctx.lineWidth = 1.4;
            ctx.stroke();
            ctx.lineWidth = 1;
          }
          // 放到足够大才写字：字数是缩放的函数，越近看得越多，最多到 48 字。
          if (lod === 'label') {
            const full = String(point.text || '').split('\n')[0];
            const max = Math.max(4, Math.min(48, Math.round(4 + (zoom - 1.15) * 10)));
            const label = full.length > max ? full.slice(0, max) + '…' : full;
            if (label !== '') {
              ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
              ctx.fillStyle = 'rgba(220,228,248,0.72)';
              ctx.fillText(label, item.x + radius + 6, item.y + 3.5);
            }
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
          setSelected(best);
        };
        const onWheel = function (event) {
          event.preventDefault();
          const before = zoomRef.current;
          const after = Math.max(0.45, Math.min(4, before * Math.exp(-event.deltaY * 0.0012)));
          if (after === before) return;
          // 以鼠标所指的位置为缩放中心：先算出光标相对画布中心的位置，
          // 再把平移量补回去，缩放前后光标下那个点保持不动。
          const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
          const width = canvas.clientWidth || 1;
          const height = canvas.clientHeight || 1;
          const mx = event.clientX - rect.left - width / 2;
          const my = event.clientY - rect.top - height / 2;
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
          if (event.key === 'Escape') props.onClose();
        };
        window.addEventListener('keydown', onKey);
        return function () {
          window.removeEventListener('keydown', onKey);
        };
      }, [props.onClose]);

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
          h('h2', null, '记忆海'),
          h('div', { className: 'umem-seasub' }, '所有记忆都在这里。只给你看：不进上下文，也不改动任何文件。'),
          h(
            'div',
            { className: 'umem-seastats' },
            h('span', null, h('b', null, String(points.length)), ' 颗星'),
            h('span', null, h('b', null, String(edges.length)), ' 条连线'),
            h('span', null, h('b', null, String(legend.length)), ' 片记忆'),
          ),
        ),
        h('button', { className: 'umem-seaclose', onClick: props.onClose }, '关闭'),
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
                className: 'umem-seachip',
                'data-on': off ? '0' : '1',
                onClick: function () {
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
              { className: 'umem-seacard' },
              h('div', { className: 'umem-seakind' }, selectedPoint.label),
              h('div', { className: 'umem-seatext' }, selectedPoint.text),
              h(
                'div',
                { className: 'umem-seameta' },
                h('span', null, '所在：' + (selectedPoint.where || '—')),
                h('span', null, selectedPoint.tokens.size + ' 个关键词'),
              ),
            )
          : null,
        noCanvas ? h('div', { className: 'umem-seabad' }, '这个环境没有 Canvas 2D，星海画不出来。') : null,
        h('div', { className: 'umem-seahint' }, '左键拖动旋转 · 右键拖动平移 · 滚轮对着光标缩放 · 点星看原文 · Esc 关闭'),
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
      // 记忆海：全屏只读浮层。开关只存在这个面板实例里，关掉页面就没了。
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
        try {
          const data = await call('load');
          if (!data || data.ok !== true) throw new Error((data && data.error) || '读取失败');
          const docMap = {};
          const savedMap = {};
          const rawMap = {};
          let stale = false;
          for (const entry of data.files) {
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
                ? '自动提议提醒已开启：AI 从下一轮对话起会主动提议值得长期记住的偏好（仍然只进「待确认」，要用户点「采纳」才写）。'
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
          const data = await call('saveDoc', { file: active, doc: docs[active] });
          if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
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
      }, [active, docs, staleHost]);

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
          const data = await call('preview');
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
      const openModeEditor = useCallback(async function (kind, item) {
        setMessage(null);
        const file = typeof item.file === 'string' ? item.file : '';
        setModeForm({
          kind: kind,
          id: item.id,
          name: item.name,
          body: item.body,
          file: file,
          detail: '',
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
          if (modeForm.name.trim() === '' || modeForm.body.trim() === '') {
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
              body: modeForm.body,
            };
            // 空文件名 = 这条工作流没有树状详情，字段不出现，老数据格式不变。
            const file = typeof modeForm.file === 'string' ? modeForm.file.trim() : '';
            if (file !== '') payload.file = file;
            // 只在真正拿到过详情正文、或者用户写过时发；否则不发，服务端不会
            // 覆盖已有文件（加载失败时保存不该把详情抹掉）。
            if (typeof modeForm.detail === 'string' && modeForm.detail.trim() !== '') payload.detail = modeForm.detail;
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
        [modeForm],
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
      // 伪标签页背后都没有记忆文件：没有编辑器，也没有「未保存」可言。
      const isPseudo = isPending || isTemp || isWorkflow || isGoal || isSettings;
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
                'AI 只有在提议时才会往这里放东西——放进来也不会自动写入，必须用户点「采纳」。',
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
                h('span', { className: 'umem-target' }, targetTitle(item.file)),
                h('span', { className: 'umem-stage' }, STAGE[item.status] || item.status),
              ),
              h('pre', { className: 'umem-text' }, item.text),
              item.why ? h('div', { className: 'umem-why' }, '理由：' + item.why) : null,
              item.note ? h('div', { className: 'umem-why' }, '结果：' + item.note) : null,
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
          const card = function (item) {
            const isDefault = kind === 'workflow' && modes.defaultWorkflow === item.id;
            if (modeForm !== null && modeForm.kind === kind && modeForm.id !== '' && modeForm.id === item.id) {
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
                    disabled: busy,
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
            creating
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
                  h(
                    'button',
                    {
                      className: 'umem-btn',
                      disabled: busy,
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
        report && Array.isArray(report.sections)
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
          h('input', {
            className: 'umem-gtitle',
            style: { fontSize: '15px' },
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
            '收起只是输入框旁不再显示那个按钮；这个会话选的工作流/目标照旧生效，注入不变。默认都显示。',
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
        { className: 'umem-root' },
        style,
        renderOverlay(
          seaOpen
            ? h(MemorySea, {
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
          h('div', { className: 'umem-title' }, '多级记忆'),
          h(
            'div',
            { className: 'umem-sub' },
            '文件位置：' + (dir || '（未知）') +
              (report
                ? '　|　整块注入 ' + report.injectedChars + ' / ' + report.totalChars + ' 字（保留 ' +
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
                ? '当前状态来自插件配置（配置文件里写了 autoCapture），点一下就用面板的设置覆盖它。'
                : '开启后，AI 会在对话里主动提议值得长期记住的偏好——提议只进「待确认」，用户点「采纳」才会写进记忆。',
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
                className: 'umem-btn',
                disabled: status !== 'ready',
                onClick: function () {
                  setSeaOpen(true);
                },
              },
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
          { className: 'umem-tabs' },
          visibleTabs.map(function (entry) {
            const pseudo =
              entry.file === PENDING_KEY ||
              entry.file === TEMP_KEY ||
              entry.file === WORKFLOW_KEY ||
              entry.file === GOAL_KEY ||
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
                onClick: function () {
                  setActive(entry.file);
                  writeActiveTab(entry.file);
                  setMessage(null);
                  if (entry.file === PENDING_KEY) void loadSuggestions();
                  if (entry.file === TEMP_KEY) void loadTemp();
                  if (entry.file === WORKFLOW_KEY || entry.file === GOAL_KEY) void loadModes();
                },
              },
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
          current.hint + (isPseudo ? '' : '　|　' + current.file),
        ),
        h(
          'div',
          { className: 'umem-body', 'data-flat': isPseudo ? '1' : '0' },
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
                    if (isTemp) void loadTemp();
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
                ? '「采纳」只是通知 AI 下一轮来写；左下角补充框里的字，也是点「采纳」那一刻才存下来。采纳后到 AI 下一轮开跑之前，可以「撤销采纳」。'
                : isTemp
                  ? '临时记忆有自己的预算（默认 1200 字符），不吃长期记忆的额度。只在被明确要求时才新增；标成完成的条目立刻从注入里消失——「完成即清理」，数据留在这里可恢复。'
                  : isWorkflow
                    ? '工作流有默认：没单独选过的会话都跟随它，chip 里选「不用」可以关掉默认。改完不用重启，选过的会话下一步就用新正文。'
                    : isGoal
                      ? '短期目标没有默认，也不沿用上一次：没选目标的会话不会带任何目标。改完不用重启，选过的会话下一步就用新正文。'
                      : isSettings
                      ? '这里的开关只改变面板，不改变注入；想让它真的不进上下文，得删改文件内容。'
                      : '每条是一个条目：整条进上下文，或整条不进。标了「固定」的条目在预算不够时优先保留；手改文件时在条目上一行写 <!-- keep --> 也一样。保存后立即生效，无需重启。',
          ),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const disposers = [];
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
