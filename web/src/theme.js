// The theme, and whether the PDF pages follow it. This is a classic script in the head and not a module:
// it has to run before the first paint, and the Content-Security-Policy allows no inline scripts.
{
  const THEME_KEY = 'easyreader.theme';
  const PAGES_KEY = 'easyreader.pdfColors';
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');

  /** Applies the stored choices; app.css goes by the two attributes set on the root element. */
  const show = () => {
    const choice = localStorage.getItem(THEME_KEY) ?? 'system';
    const theme = choice === 'system' ? (system.matches ? 'dark' : 'light') : choice;
    const darkPages = localStorage.getItem(PAGES_KEY) !== 'original';
    root.dataset.theme = theme;
    root.dataset.pages = theme === 'dark' && darkPages ? 'dark' : 'original';
    // The browser paints this behind the page until the stylesheet is there.
    document.querySelector('meta[name="color-scheme"]').content = theme;
    for (const option of document.querySelectorAll('[data-theme-choice]')) {
      option.setAttribute('aria-pressed', String(option.dataset.themeChoice === choice));
    }
    document.getElementById('dark-pages')?.setAttribute('aria-pressed', String(darkPages));
  };
  const store = (key, value) => {
    localStorage.setItem(key, value);
    show();
  };

  show();
  system.addEventListener('change', show);
  addEventListener('storage', show); // a choice made in another tab

  document.addEventListener('DOMContentLoaded', () => {
    for (const option of document.querySelectorAll('[data-theme-choice]')) {
      option.addEventListener('click', () => store(THEME_KEY, option.dataset.themeChoice));
    }
    document.getElementById('dark-pages').addEventListener('click', () =>
      store(PAGES_KEY, root.dataset.pages === 'dark' ? 'original' : 'dark'));
    show();
  });
}
