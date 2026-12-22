import LocalizationProvider from "../libraries/common/cs/l10n.js";

export default class BackgroundLocalizationProvider extends LocalizationProvider {
  constructor() {
    super();
    this.loaded = [];
    this.generalLoaded = false;
    this.bundledLoaded = false;
    // Note: chrome.i18n.getUILanguage is not available Chrome 96-99
    this._locales = LocalizationProvider.determineLocales(chrome.i18n.getUILanguage && chrome.i18n.getUILanguage());
  }

  loadFromCache({ messages, loaded }) {
    // This will REMOVE any messages that were already loaded.
    this.messages = messages;
    this.bundledLoaded = true;
    this._reconfigure();
    this.loaded = loaded;
  }

  async _loadAllBundled() {
    if (this.bundledLoaded) return;
    if (this._locales.size === 0) {
      // English environment.
      this.bundledLoaded = true;
      return;
    }

    for (const locale of this._locales) {
      const url = `/addons-l10n/${locale}.json`;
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

  async load(addonIds) {
    await this._loadAllBundled();

    addonIds = ["_general", ...addonIds].filter(
      (addonId) => !addonId.startsWith("//") && !this.loaded.includes(addonId)
    );

    for (const addonId of addonIds) {
      const url = `/addons-l10n/en/${addonId}.json`;
      try {
        const resp = await fetch(url);
        const messages = await resp.json();
        this.messages = Object.assign(messages, this.messages);
      } catch (e) {
        if (addonId === "_general") {
          throw new Error("Missing addons-l10n/en/_general.json!", { cause: e });
        }
      }
    }

    if (!this.generalLoaded) {
      this._reconfigure();
      this.generalLoaded = true;
    }
    this.loaded = this.loaded.concat(addonIds);

    // Store in local session cache
    chrome.storage.session?.set({ l10nCache: { messages: this.messages, loaded: this.loaded } }).catch((err) => {
      // No problem. Cache is not crucial.
      console.error(err);
    });
  }
}
