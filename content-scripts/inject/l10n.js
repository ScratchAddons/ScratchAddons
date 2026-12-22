import LocalizationProvider from "../../libraries/common/cs/l10n.js";

export default class UserscriptLocalizationProvider extends LocalizationProvider {
  constructor(urlPrefix) {
    super();
    this.urlPrefix = urlPrefix;
    this.bundledLoaded = false;
    this.generalLoaded = false;
    this._locales = LocalizationProvider.determineLocales(/scratchlanguage=([\w-]+)/.exec(document.cookie)?.[1]);
  }

  /**
   * Loads all bundled (non-English) translations.
   */
  async _loadAllBundled() {
    if (this.bundledLoaded) return;
    if (this._locales.size === 0) {
      // English environment.
      this.bundledLoaded = true;
      return;
    }

    for (const locale of this._locales) {
      const url = `${this.urlPrefix}/${locale}.json`;
      try {
        const resp = await fetch(url);
        const messages = await resp.json();
        this.messages = Object.assign(messages, this.messages);
      } catch (_) {
        this._locales.delete(locale);
      }
    }

    if (this._locales.size === 0) {
      // If all locales are unsupported
      this.bundledLoaded = true;
      return;
    }

    this._reconfigure();
    this.generalLoaded = true;
    this.bundledLoaded = true;
  }

  async loadByAddonId(addonId) {
    await this._loadAllBundled();

    if (addonId !== "_general" && !this.generalLoaded) {
      await this.loadByAddonId("_general");
    }
    const url = `${this.urlPrefix}/en/${addonId}.json`;
    try {
      const resp = await fetch(url);
      const messages = await resp.json();
      this.messages = Object.assign(messages, this.messages);
    } catch (e) {
      if (addonId === "_general") {
        throw new Error("Missing addons-l10n/en/_general.json!", { cause: e });
      }
    }

    if (!this.generalLoaded) {
      this._reconfigure();
      this.generalLoaded = true;
    }
  }
}
