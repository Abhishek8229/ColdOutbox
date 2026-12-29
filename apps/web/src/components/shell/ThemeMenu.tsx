import { useTheme, resolved, type ThemePreference } from '../../theme.ts';
import { CheckIcon, MonitorIcon, MoonIcon, SunIcon } from '../icons.ts';
import { PopoverPanel, useIds, usePopover } from '../ui/Popover.tsx';

const SYSTEM = { value: 'system' as ThemePreference, label: 'System', Icon: MonitorIcon };
const OPTIONS: { value: ThemePreference; label: string; Icon: typeof SunIcon }[] = [
  { value: 'light', label: 'Light', Icon: SunIcon },
  { value: 'dark', label: 'Dark', Icon: MoonIcon },
  SYSTEM,
];

/**
 * The appearance control: one icon key that opens Light, Dark and System. The icon shows the current
 * choice; the switch animates from the key (see theme.ts). Works signed in and signed out.
 */
export function ThemeMenu({ align = 'end', className = '' }: { align?: 'start' | 'end'; className?: string }) {
  const [pref, setPref] = useTheme();
  const [pop, trigger, panel] = usePopover();
  const id = useIds('theme');
  const current = OPTIONS.find((o) => o.value === pref) ?? SYSTEM;
  const shown = pref === 'system' ? `System (${resolved('system')})` : current.label;
  const Icon = current.Icon;
  return (
    <div className={`utility theme-menu ${className}`.trim()}>
      <button
        ref={trigger}
        type="button"
        className="utility__button theme-menu__button"
        aria-label={`Theme: ${shown}`}
        aria-expanded={pop.open}
        aria-controls={id}
        data-tip="Theme"
        data-tip-sub={shown}
        data-tip-side="bottom"
        data-theme={pref}
        onClick={pop.toggle}
      >
        <span className="theme-menu__icon" key={pref}>
          <Icon aria-hidden />
        </span>
      </button>
      <PopoverPanel state={pop} panel={panel} id={id} label="Theme" align={align} className="theme-menu__panel">
        <p className="popover__label">Theme</p>
        <ul className="popover__list">
          {OPTIONS.map(({ value, label, Icon: OptionIcon }) => (
            <li key={value}>
              <button
                type="button"
                className="popover__item"
                aria-pressed={pref === value}
                data-autofocus={pref === value ? '' : undefined}
                onClick={(event) => {
                  const r = (trigger.current ?? event.currentTarget).getBoundingClientRect();
                  pop.close();
                  setPref(value, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
                }}
              >
                <OptionIcon aria-hidden />
                <span className="popover__item-title">{label}</span>
                {pref === value ? <CheckIcon aria-hidden className="popover__tick" /> : null}
              </button>
            </li>
          ))}
        </ul>
      </PopoverPanel>
    </div>
  );
}
