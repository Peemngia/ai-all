// Theme tokens shared by the UI and the contrast test (UMD-style).
(function (root) {
  const themes = {
    light: { bg: '#F5F4F0', text: '#4D4C4B', surface: '#FFFFFF', accent: '#D97757', accentText: '#1F1E1D', muted: '#5F5E5B', border: '#DDDAD0' },
    dark: { bg: '#262624', text: '#E8E6DF', surface: '#30302E', accent: '#E08A6D', accentText: '#1F1E1D', muted: '#B5B2A8', border: '#464542' },
    'mono-bw': { bg: '#FFFFFF', text: '#000000', surface: '#FFFFFF', accent: '#000000', accentText: '#FFFFFF', muted: '#333333', border: '#000000' },
    'mono-black': { bg: '#000000', text: '#FFFFFF', surface: '#0D0D0D', accent: '#FFFFFF', accentText: '#000000', muted: '#B3B3B3', border: '#444444' },
    'mono-light': { bg: '#F1F1F1', text: '#111111', surface: '#FFFFFF', accent: '#000000', accentText: '#FFFFFF', muted: '#555555', border: '#BBBBBB' },
    'mono-gray': { bg: '#1C1C1C', text: '#F2F2F2', surface: '#2A2A2A', accent: '#F2F2F2', accentText: '#1C1C1C', muted: '#BDBDBD', border: '#6E6E6E' },
  };
  const lum = h => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const api = { themes, contrast };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Themes = api;
})(typeof self !== 'undefined' ? self : this);
