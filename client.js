window.__ModuleLoader__.load({
  id: '@local/industrial-development-mode',
  meta() {
    return {
      stylesheets: {
        'client.css': {
          text: () => `
.dsh-idm-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 28px;
  padding: 0 4px 0 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

@media (hover: hover) {
  .dsh-idm-trigger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsh-idm-trigger:focus-visible {
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}

.dsh-idm-trigger:disabled {
  opacity: 0.45;
  cursor: default;
}

.dsh-idm-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  transition: color 120ms ease;
}

.dsh-idm-icon svg {
  width: 16px;
  height: 16px;
  display: block;
}

.dsh-idm-enforced {
  color: var(--dsw-alias-state-error-primary);
}

.dsh-idm-advisory {
  color: var(--dsw-alias-state-business-primary);
}

.dsh-idm-off {
  color: var(--dsw-alias-label-caption);
}

.dsh-idm-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  color: var(--dsw-alias-label-caption);
  transition: transform 120ms ease;
}

.dsh-idm-chevron-open {
  transform: rotate(180deg);
}

.dsh-idm-menu {
  min-width: 116px !important;
}

.dsh-idm-menu [role='presentation'] {
  text-align: center;
  justify-content: center;
  padding-inline: 8px;
}

.dsh-idm-contract-approval {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 8px calc(var(--dsh-composer-side-clearance, 0px) + 16px) 12px;
}

.dsh-idm-contract-card {
  overflow: hidden;
  width: 100%;
  max-width: var(--dsh-chat-content-width, 760px);
  border: 1px solid var(--dsw-alias-state-warn-secondary);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-specific-input-major);
  box-shadow: var(--dsw-shadow-lv2);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsh-idm-contract-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-primary);
  font-size: 13px;
  line-height: 18px;
}

.dsh-idm-contract-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.dsh-idm-contract-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  box-sizing: border-box;
  max-height: var(--dsh-composer-text-max-height, 40vh);
  overflow-y: auto;
  padding: 12px 16px 0;
}

.dsh-idm-contract-body:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}

.dsh-idm-contract-title {
  color: var(--dsw-alias-label-primary);
  font-size: 15px;
  font-weight: 500;
  line-height: 24px;
}

.dsh-idm-contract-detail {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  white-space: pre-wrap;
  word-break: break-word;
}

.dsh-idm-contract-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 14px 16px;
}

.dsh-idm-contract-error {
  margin-right: auto;
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
}
`.trim()
        }
      }
    };
  },
  factory(require) {
    const React = require('react');
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const h = React.createElement;
    const { Menu, Tooltip, Button, IconChevronDownOutlineRegular } = primitives;

    const LOCALE_NS = 'industrial-development-mode';
    const MODES = ['enforced', 'advisory', 'off'];
    const MODE_SET = new Set(MODES);
    const MODE_COLORS = {
      enforced: 'var(--dsw-alias-state-error-primary)',
      advisory: 'var(--dsw-alias-state-business-primary)',
      off: 'var(--dsw-alias-label-caption)'
    };

    const LOCALE_DICTS = {
      zh: {
        title: '工业化开发模式',
        tooltip: '工业化开发模式：{mode}',
        enforced: '强制',
        advisory: '建议',
        off: '关闭',
        contractAria: '工业化开发契约',
        contractPending: '工业化开发契约 · 等待确认',
        allowOnce: '允许一次',
        reject: '拒绝',
        submitting: '提交中…',
        submitFailed: '提交失败，请重试。'
      },
      en: {
        title: 'Industrial development mode',
        tooltip: 'Industrial development mode: {mode}',
        enforced: 'Enforced',
        advisory: 'Advisory',
        off: 'Off',
        contractAria: 'Industrial development contract',
        contractPending: 'Industrial development contract · awaiting confirmation',
        allowOnce: 'Allow once',
        reject: 'Reject',
        submitting: 'Submitting…',
        submitFailed: 'Submit failed. Please try again.'
      }
    };

    function HammerIcon(props) {
      const color = MODE_COLORS[props.mode] ?? MODE_COLORS.off;
      return h(
        'span',
        {
          className: `dsh-idm-icon dsh-idm-${props.mode}`,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '16px',
            height: '16px',
            color
          },
          'aria-hidden': true
        },
        h(
          'svg',
          {
            viewBox: '0 0 24 24',
            width: 16,
            height: 16,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.85,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true
          },
          h('path', { d: 'm15 12-8.373 8.373a1 1 0 1 1-3-3L12 9' }),
          h('path', { d: 'm18 15 4-4' }),
          h('path', {
            d: 'm21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5'
          })
        )
      );
    }

    function selectContractApproval(pendingInteraction) {
      if (!pendingInteraction || pendingInteraction.kind !== 'question') return null;
      const questions = Array.isArray(pendingInteraction.questions) ? pendingInteraction.questions : [];
      if (questions.length !== 1) return null;
      const item = questions[0];
      if (!item || item.id !== 'industrial-contract' || item.intent?.kind !== 'approval') return null;
      return { pending: pendingInteraction, item, intent: item.intent };
    }

    function ContractApproval(props) {
      const { pending, item, intent } = props.matched;
      const translate = typeof props.t === 'function'
        ? props.t
        : (key) => LOCALE_DICTS.zh[key] ?? key;
      const resolveDisplay = (text) => {
        if (typeof props.resolveText === 'function') return props.resolveText(text);
        return text?.zh ?? text?.en ?? '';
      };
      const title = intent.display?.question ? resolveDisplay(intent.display.question) : item.question;
      const allowLabel = intent.display?.approve ? resolveDisplay(intent.display.approve) : intent.approve;
      const [busy, setBusy] = React.useState(false);
      const [failed, setFailed] = React.useState(false);

      React.useEffect(() => {
        setBusy(false);
        setFailed(false);
      }, [pending.key]);

      const answer = React.useCallback((label) => {
        if (busy) return;
        const state = pending.snapshot();
        if (state.closed || state.channel === 'none') return;
        setBusy(true);
        setFailed(false);
        pending.answer({ answers: [{ id: item.id, selected: [label] }] }).catch(() => {
          setBusy(false);
          setFailed(true);
        });
      }, [busy, item.id, pending]);

      return h(
        'div',
        { className: 'dsh-idm-contract-approval' },
        h(
          'div',
          {
            className: 'dsh-idm-contract-card',
            role: 'group',
            'aria-label': translate('contractAria'),
            'aria-busy': busy,
            'data-approval-key': pending.key
          },
          h(
            'div',
            { className: 'dsh-idm-contract-strip' },
            h('span', { className: 'dsh-idm-contract-dot', 'aria-hidden': true }),
            translate('contractPending')
          ),
          h(
            'div',
            { className: 'dsh-idm-contract-body', tabIndex: 0 },
            h('div', { className: 'dsh-idm-contract-title' }, title),
            h('pre', { className: 'dsh-idm-contract-detail' }, item.detail ?? '')
          ),
          h(
            'div',
            { className: 'dsh-idm-contract-actions' },
            failed
              ? h('span', { className: 'dsh-idm-contract-error', role: 'alert' }, translate('submitFailed'))
              : null,
            h(
              Button,
              { variant: 'outline', disabled: busy, onClick: () => answer(intent.reject) },
              translate('reject')
            ),
            h(
              Button,
              { variant: 'primary', disabled: busy, onClick: () => answer(intent.approve) },
              busy ? translate('submitting') : allowLabel
            )
          )
        )
      );
    }

    function ModeControl(props) {
      const sessionId = props.sessionId;
      const translate = typeof props.t === 'function'
        ? props.t
        : (key, vars) => {
            const raw = LOCALE_DICTS.zh[key] ?? key;
            return vars ? raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : raw;
          };

      const [mode, setMode] = React.useState('enforced');
      const [open, setOpen] = React.useState(false);
      const [busy, setBusy] = React.useState(false);

      React.useEffect(() => {
        setOpen(false);
        if (!sessionId) return undefined;
        let cancelled = false;
        fetch('/industrial-development-mode/api', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'get', sessionId })
        })
          .then((response) => response.json())
          .then((value) => {
            if (!cancelled && value?.ok && MODE_SET.has(value.mode)) {
              setMode(value.mode);
            }
          })
          .catch(() => {});
        return () => {
          cancelled = true;
        };
      }, [sessionId]);

      const closeMenu = React.useCallback(() => {
        setOpen(false);
      }, []);

      const handleSelect = React.useCallback(async (nextMode) => {
        setOpen(false);
        if (!sessionId || !MODE_SET.has(nextMode) || nextMode === mode) return;
        setBusy(true);
        try {
          const response = await fetch('/industrial-development-mode/api', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'set', sessionId, mode: nextMode })
          });
          const value = await response.json();
          if (value?.ok && MODE_SET.has(value.mode)) {
            setMode(value.mode);
          }
        } catch {
          // 请求失败时保持当前模式状态不变
        } finally {
          setBusy(false);
        }
      }, [mode, sessionId]);

      const currentLabel = translate(mode);
      const tooltipLabel = translate('tooltip', { mode: currentLabel });

      const items = React.useMemo(() => [
        { type: 'label', id: 'heading', text: translate('title') },
        ...MODES.map((id) => ({
          id,
          label: translate(id),
          icon: h(HammerIcon, { mode: id })
        }))
      ], [translate]);

      const triggerButton = h(
        'button',
        {
          type: 'button',
          className: 'dsh-idm-trigger',
          disabled: busy || !sessionId,
          'aria-label': tooltipLabel,
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          onClick: () => setOpen((prev) => !prev)
        },
        h(HammerIcon, { mode }),
        h(
          'span',
          {
            className: open ? 'dsh-idm-chevron dsh-idm-chevron-open' : 'dsh-idm-chevron',
            'aria-hidden': true
          },
          h(IconChevronDownOutlineRegular)
        )
      );

      const anchor = Tooltip
        ? h(
            Tooltip,
            {
              label: tooltipLabel,
              side: 'top',
              delayMs: 300,
              disabled: open,
              portal: true
            },
            triggerButton
          )
        : triggerButton;

      return h(Menu, {
        open,
        items,
        selectedId: mode,
        onSelect: handleSelect,
        onClose: closeMenu,
        side: 'top',
        align: 'end',
        portal: true,
        listClassName: 'dsh-idm-menu',
        anchor
      });
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(LOCALE_NS, LOCALE_DICTS),
          'industrial-development-mode: locale'
        );
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'industrial-development-mode',
          order: 0,
          locale: LOCALE_NS
        }, ModeControl));
        ctx.slots.inject('conversation.composer', () => ctx.slots.register({
          name: 'conversation.composer',
          priority: -2,
          locale: LOCALE_NS,
          select: ({ pendingInteraction }) => selectContractApproval(pendingInteraction),
          inject: () => ({
            resolveText: (text) => (typeof ctx.locale.resolveText === 'function'
              ? ctx.locale.resolveText(text)
              : (text?.zh ?? text?.en ?? ''))
          })
        }, ContractApproval));
      }
    };
  }
});
