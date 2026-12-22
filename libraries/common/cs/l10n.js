import { escapeHTML } from "./autoescaper.js";
import { MessageFormatter, pluralTypeHandler } from "../../thirdparty/cs/icu-message-formatter.es.min.js";

// This library is shared between background and userscript.
// Subclasses are responsible for implementing methods to load translations.

export default class LocalizationProvider extends EventTarget {
  constructor() {
    super();
    this.messages = {};
    this._reconfigure();
  }

  static determineLocales(preferredLocale) {
    const langCode = (preferredLocale || navigator.language).toLowerCase();
    const locales = new Set();

    locales.add(langCode);

    if (langCode.startsWith("pt")) locales.add("pt-br");

    if (langCode.includes("-")) {
      locales.add(langCode.split("-")[0]);
    }

    locales.delete("en"); // English should NOT appear here

    return locales;
  }

  _reconfigure() {
    const locale = this.locale;
    this._date = new Intl.DateTimeFormat(locale);
    this._datetime = new Intl.DateTimeFormat(locale, {
      timeStyle: "short",
      dateStyle: "short",
    });
    this.formatter = new MessageFormatter(locale, {
      plural: pluralTypeHandler,
    });
  }

  _get(key, placeholders, messageHandler, fallback) {
    messageHandler = messageHandler || ((m) => m);
    if (Object.prototype.hasOwnProperty.call(this.messages, key)) {
      const rawMessage = this.messages[key];
      // English source file may use Structured JSON, non-English files use keyvalue JSON
      const message = messageHandler(rawMessage.string || rawMessage);
      return this.formatter.format(message, placeholders);
    }
    if (!fallback) (globalThis.scratchAddons?.console || console).warn("Key missing:", key);
    return fallback || key;
  }

  get(key, placeholders = {}, fallback = "") {
    return this._get(key, placeholders, null, fallback);
  }

  escaped(key, placeholders = {}, fallback = "") {
    return this._get(key, placeholders, (message) => escapeHTML(message), fallback);
  }

  get locale() {
    return this.messages._locale || "en";
  }

  get localeName() {
    return this.messages._locale_name || "English";
  }

  date(dateObj) {
    return this._date.format(dateObj);
  }

  datetime(dateObj) {
    return this._datetime.format(dateObj);
  }
}
