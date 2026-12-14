// 電波なし表示＋Service Worker の登録。scan.js には触らない（#dataInfo の文言から版の日付を読む）。
(function () {
  var bar = document.getElementById("offlineBar");
  function dataDate() {
    var m = /(\d{4})-(\d{2})-(\d{2})/.exec((document.getElementById("dataInfo") || {}).textContent || "");
    return m ? Number(m[2]) + "月" + Number(m[3]) + "日" : "";
  }
  function render() {
    if (!bar) return;
    var off = navigator.onLine === false;
    bar.hidden = !off;
    if (off) { var d = dataDate(); bar.textContent = "電波なし（手元のデータ" + (d ? " " + d + "の版" : "") + "で表示中）"; }
  }
  window.addEventListener("online", render);
  window.addEventListener("offline", render);
  var di = document.getElementById("dataInfo");
  if (di && window.MutationObserver) new MutationObserver(render).observe(di, { childList: true, characterData: true, subtree: true });
  render();
  if ("serviceWorker" in navigator) window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () {}); });
})();
