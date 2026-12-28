// Browser half of dsh-layered-memory-client: a switch for the volatile
// autoWrite setting on the plugin's row configuration page.
window.__ModuleLoader__.load({
  id: 'dsh-layered-memory-client',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'plugin.layeredMemory';
    const zh = {
      summary: '把每轮正常完成的对话原文保存到当前工程的本地记忆（默认关闭，仅本地）',
      label: '自动写入完成的轮次',
      hintOn: '已开启：只在轮次正常完成（completed）时，把脱敏后的用户与助手最终文本追加到当前工程的 .dsh-memory/memory.jsonl。仅本地保存，不联网；它不是事实或摘要，结构化记忆仍需显式调用 record_summary / add_facts / record_experience。',
      hintOff: '已关闭：不会自动写入任何对话。开启后只把正常完成的轮次作为原始 turn 记忆保存在当前工程目录内；不联网。',
      loading: '正在读取配置…',
      unavailable: '当前 profile 未提供此插件的配置表单（请确认插件已启用并被 DSH 0.4+ 加载）。',
      readOnly: '当前配置只读（可能被更高层配置覆盖），无法在这里修改。',
      saving: '正在保存…',
      saveRefused: '保存被拒绝：配置可能被更高层覆盖或校验失败。',
      saveFailed: '保存失败：请稍后重试。',
    };
    const en = {
      summary: 'Save raw completed turns into this project’s local memory (off by default; local only).',
      label: 'Auto-write completed turns',
      hintOn: 'On: when a turn finishes normally (completed), redacted user and final assistant text is appended to this project’s .dsh-memory/memory.jsonl. Local only, no network. It is a raw turn record, not a fact or summary; structured memory still needs explicit record_summary / add_facts / record_experience calls.',
      hintOff: 'Off: no conversation is written automatically. When enabled, only normally completed turns are stored as raw turn memories inside this project folder. No network.',
      loading: 'Loading configuration…',
      unavailable: 'This profile does not provide a configuration form for this plugin (make sure it is enabled and loaded by DSH 0.4+).',
      readOnly: 'This configuration is read-only (it may be overridden by a higher layer).',
      saving: 'Saving…',
      saveRefused: 'The save was refused: the value may be overridden by a higher layer or failed validation.',
      saveFailed: 'The save failed. Please try again.',
    };

    const CSS = [
      '.lm-config-row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:12px 0;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);}',
      '.lm-config-text{flex:1;min-width:0;display:grid;gap:6px;}',
      '.lm-config-label{min-width:0;}',
      '.lm-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary);}',
      '.lm-error{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);}',
      '.lm-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer;}',
      '.lm-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary);}',
      '.lm-switch:disabled{cursor:default;opacity:.5;}',
      '.lm-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;}',
      '.lm-thumb{display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground);transition:transform 120ms ease;}',
      '.lm-switch[aria-checked="false"] .lm-thumb{background:var(--dsw-alias-switch-thumb);}',
      '.lm-switch[aria-checked="true"] .lm-thumb{transform:translateX(16px);}',
    ].join('\n');

    function ConfigPage(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      const form = props.form;
      const snap = form && form.state;
      const ready = !!(snap && snap.status === 'ready' && snap.value);
      const snapshotValue = ready && snap.value.autoWrite === true;
      const writable = !!(snap && snap.writable);
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      const [displayValue, setDisplayValue] = React.useState(snapshotValue);
      const hintId = React.useId();

      React.useEffect(() => {
        setDisplayValue(snapshotValue);
      }, [snapshotValue, snap && snap.revision]);

      if (props.view === 'summary') return h('span', null, t('summary'));
      if (!form) return h('p', { className: 'lm-hint' }, t('unavailable'));
      if (snap.status === 'loading') return h('p', { className: 'lm-hint', role: 'status' }, t('loading'));
      if (!ready) return h('p', { className: 'lm-hint' }, t('unavailable'));

      const disabled = busy || !writable;
      const onToggle = async (next) => {
        if (disabled) return;
        setBusy(true);
        setMessage(null);
        try {
          const ok = await form.mutate(
            [{ op: 'set', path: ['autoWrite'], value: next }],
            snap.revision,
          );
          if (ok) setDisplayValue(next);
          else setMessage(t('saveRefused'));
        } catch {
          setMessage(t('saveFailed'));
        } finally {
          setBusy(false);
        }
      };

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('div', { className: 'lm-config-row' },
          h('div', { className: 'lm-config-text' },
            h('label', { className: 'lm-config-label', htmlFor: hintId + '-switch' }, t('label')),
            h('p', { className: 'lm-hint', id: hintId }, displayValue ? t('hintOn') : t('hintOff')),
            !writable ? h('p', { className: 'lm-hint' }, t('readOnly')) : null,
            busy ? h('p', { className: 'lm-hint', role: 'status' }, t('saving')) : null,
            message ? h('p', { className: 'lm-error', role: 'alert' }, message) : null,
          ),
          h('button', {
            id: hintId + '-switch',
            type: 'button',
            role: 'switch',
            'aria-checked': displayValue,
            'aria-label': t('label'),
            'aria-describedby': hintId,
            className: 'lm-switch',
            disabled,
            onClick: () => { void onToggle(!displayValue); },
          }, h('span', { className: 'lm-thumb' })),
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'layered-memory: locale');
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-layered-memory-client#layered-memory',
          locale: NS,
        }, ConfigPage));
      },
    };
  },
});
