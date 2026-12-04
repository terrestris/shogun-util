global.fetch = jest.fn();

// OpenLayers maps observe their viewport size; jsdom does not implement this API.
global.ResizeObserver = jest.fn().mockImplementation(() => ({
  observe: jest.fn(),
  unobserve: jest.fn(),
  disconnect: jest.fn()
}));

['_csrf_header', '_csrf'].forEach(csrfMeta => {
  const meta = document.createElement('meta');
  meta.setAttribute('name', csrfMeta);
  meta.setAttribute('content', Math.floor(Math.random() * Date.now()).toString(36));
  document.head.appendChild(meta);
});
