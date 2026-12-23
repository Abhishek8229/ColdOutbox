import { useId } from 'react';
import { useTheme, type ThemePreference } from '../../theme.ts';
import { MoonIcon, SunIcon, SystemIcon } from '../icons.ts';

const OPTIONS: [ThemePreference, string, typeof SunIcon][] = [
  ['light', 'Light', SunIcon],
  ['dark', 'Dark', MoonIcon],
  ['system', 'System', SystemIcon],
];

/** Light, dark or the device's setting, as three keys on a tray. */
export function ThemeSwitch({ label = 'Appearance' }: { label?: string }) {
  const [pref, setPref] = useTheme();
  const name = useId();
  return (
    <fieldset className="theme-switch">
      <legend className="visually-hidden">{label}</legend>
      {OPTIONS.map(([value, text, Icon]) => (
        <label key={value} className="theme-switch__option">
          <input
            type="radio"
            name={name}
            value={value}
            checked={pref === value}
            onChange={() => {
              setPref(value);
            }}
          />
          <Icon aria-hidden />
          <span>{text}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function ThemeSwitchField() {
  return <ThemeSwitch label="Appearance" />;
}
