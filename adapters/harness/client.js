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

.dsh-idm-contract-heading {
  margin: 12px 0;
  color: var(--dsw-alias-label-primary);
  text-align: center;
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
    const { Menu, Tooltip, IconChevronDownOutlineRegular } = primitives;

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
        off: '关闭'
      },
      en: {
        title: 'Industrial development mode',
        tooltip: 'Industrial development mode: {mode}',
        enforced: 'Enforced',
        advisory: 'Advisory',
        off: 'Off'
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

    // Only the two markers emitted by the Host share the centered heading style.
    function ContractHeading({ code, meta, children }) {
      if (meta || (code !== '◆ 工业化开发契约 ◆' && code !== '◆ 结束 ◆')) return children;
      return h('h2', { className: 'dsh-idm-contract-heading', 'aria-label': code.slice(2, -2) }, code);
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
        ctx.slots.inject('conversation.chat.markdown.fence', () => ctx.slots.register({
          name: 'conversation.chat.markdown.fence',
          key: 'industrial-contract-title',
          id: 'industrial-development-mode/contract-title'
        }, ContractHeading));
      }
    };
  }
});
