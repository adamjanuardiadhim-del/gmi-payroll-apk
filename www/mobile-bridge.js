(function (global) {
  'use strict';
  const getCap = () => global.Capacitor || null;
  const isNative = () => Boolean(getCap() && typeof getCap().isNativePlatform === 'function' && getCap().isNativePlatform());

  function uint8ToBase64(uint8) {
    let binary = '';
    for (let i = 0; i < uint8.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, uint8.subarray(i, Math.min(i + 0x8000, uint8.length)));
    }
    return btoa(binary);
  }

  function triggerBrowserDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  async function saveAndShareBytes(bytesInput, fileName, mimeType = 'application/pdf') {
    const uint8 = bytesInput instanceof Uint8Array ? bytesInput : new Uint8Array(bytesInput);
    if (isNative()) {
      const { Filesystem, Share } = getCap().Plugins || {};
      if (Filesystem) {
        const safePath = fileName.replace(/[^A-Za-z0-9._-]/g, '_');
        const base64Data = uint8ToBase64(uint8);
        await Filesystem.writeFile({ path: safePath, data: base64Data, directory: 'CACHE', recursive: true });
        const uriRes = await Filesystem.getUri({ path: safePath, directory: 'CACHE' });
        if (Share && uriRes?.uri) {
          await Share.share({ title: fileName, text: `Dokumen ${fileName}`, url: uriRes.uri, dialogTitle: 'Simpan / Bagikan Dokumen' });
          return { mode: 'native-share' };
        }
        await Filesystem.writeFile({ path: `PT_GMI_Payroll/${safePath}`, data: base64Data, directory: 'DOCUMENTS', recursive: true });
        return { mode: 'native-documents' };
      }
    }
    triggerBrowserDownload(new Blob([uint8], { type: mimeType }), fileName);
    return { mode: 'browser-download' };
  }

  async function saveJsPdf(pdfDoc, fileName) {
    if (isNative()) return saveAndShareBytes(new Uint8Array(pdfDoc.output('arraybuffer')), fileName, 'application/pdf');
    pdfDoc.save(fileName);
    return { mode: 'jspdf-save' };
  }

  async function saveTextFile(textContent, fileName, mimeType = 'application/json') {
    return saveAndShareBytes(new TextEncoder().encode(textContent), fileName, mimeType);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    if (isNative()) {
      document.documentElement.classList.add('is-native-app');
      const { StatusBar, SplashScreen, App } = getCap().Plugins || {};
      try { if (StatusBar) { await StatusBar.setStyle({ style: 'DARK' }); await StatusBar.setBackgroundColor({ color: '#0f172a' }); } } catch (_) {}
      try { if (SplashScreen) setTimeout(() => SplashScreen.hide().catch(() => {}), 250); } catch (_) {}
      try {
        if (App) {
          App.addListener('backButton', () => {
            const modal = document.getElementById('customMdModal');
            if (modal && !modal.hidden) { modal.hidden = true; return; }
            const sidebar = document.getElementById('sidebar');
            if (sidebar && sidebar.classList.contains('open')) { document.getElementById('sidebarCloseBtn')?.click(); return; }
            if (!document.getElementById('tab-overview')?.classList.contains('active')) {
              document.querySelector('.nav-item[data-tab="overview"]')?.click();
              return;
            }
            App.exitApp();
          });
        }
      } catch (_) {}
    } else if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
    }
  });

  global.MobileBridge = { isNative, saveAndShareBytes, saveJsPdf, saveTextFile };
})(window);
