const viewerOrigin = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";
const streamPath = /^\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function isPdfViewerStream(event, allowsDocument) {
  if (event.isMainFrame !== false || !event.url?.startsWith(viewerOrigin + "/")) return false;
  const viewer = event.frame?.parent;
  if (!viewer || viewer !== event.initiator || viewer.url !== viewerOrigin + "/index.html"
      || viewer.origin !== viewerOrigin || event.frame.origin !== viewerOrigin) return false;
  const url = new URL(event.url);
  return streamPath.test(url.pathname) && !url.search && !url.hash
    && Boolean(viewer.parent && allowsDocument(viewer.parent.url));
}

module.exports = { isPdfViewerStream };
