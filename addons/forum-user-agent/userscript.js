export default async function ({ addon, console }) {
  if (!window.mySettings) return;
  const resolution = `${screen.width} × ${screen.height}`;
  const ua = window.mySettings.markupSet.find((x) => x.className);
  ua.openWith = window._simple_http_agent = ua.openWith.replace("version", "versions");

  if (addon.settings.get("screenResolution") === true) {
    if (!ua.openWith.includes(resolution)) {
      ua.openWith += `, ${resolution}`;
    }
    window._simple_http_agent = ua.openWith;
  }

  addon.settings.addEventListener("change", () => {
    if (addon.settings.get("screenResolution") === true) {
      if (!ua.openWith.includes(resolution)) {
        ua.openWith += `, ${resolution}`;
      }
    } else {
      ua.openWith = ua.openWith.replace(`, ${resolution}`, "");
    }
    window._simple_http_agent = ua.openWith;
  });

  if (location.pathname === "/discuss/3/topic/add/") {
    const textarea = document.getElementById("id_body");
    textarea.value = ua.openWith;
  }
}
