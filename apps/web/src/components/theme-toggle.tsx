import { Moon, Sun } from 'lucide-react';
import { Button } from '~/components/ui/button';
import { useMessages } from '~/i18n';
import { toggleTheme, useIsDark } from '~/lib/theme';

/** Icon-only button with an action name ("Switch to dark theme"). The icon follows the CSS theme, so it is right before hydration too. */
export function ThemeToggle() {
  const m = useMessages();
  const label = useIsDark() ? m.common.themeToLight : m.common.themeToDark;
  return (
    <Button variant="ghost" size="icon" onClick={toggleTheme} aria-label={label} title={label}>
      <Moon aria-hidden className="dark:hidden" />
      <Sun aria-hidden className="hidden dark:block" />
    </Button>
  );
}
