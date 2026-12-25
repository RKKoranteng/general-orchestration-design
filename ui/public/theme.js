// Light or dark. Follows the computer's setting until the button is clicked. Loaded before the page is drawn, so the wrong colours never flash.
(() => {
  const root = document.documentElement, system = matchMedia('(prefers-color-scheme: dark)');
  const set = value => { if (value === 'light' || value === 'dark') root.setAttribute('data-theme', value); else root.removeAttribute('data-theme'); };
  // A browser can block storage. The button still works then, but only until the page is reloaded.
  try { set(localStorage.getItem('theme')); } catch { /* not remembered */ }
  window.addEventListener('storage', e => { if (e.key === 'theme' || e.key === null) set(e.newValue); });
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('theme').addEventListener('click', () => {
      const computer = system.matches ? 'dark' : 'light', next = (root.getAttribute('data-theme') || computer) === 'dark' ? 'light' : 'dark';
      // Switching back to what the computer uses means following it again, so nothing is saved.
      const own = next === computer ? null : next;
      set(own);
      try { if (own) localStorage.setItem('theme', own); else localStorage.removeItem('theme'); } catch { /* not remembered */ }
    });
  });
})();
