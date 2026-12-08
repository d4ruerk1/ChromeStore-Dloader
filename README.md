# Dloader — Estensione per Chrome, Chromium e Firefox

Estensione Manifest V3 per sostituire la gestione nativa dei download del browser con un motore multi-connessione HTTP/HTTPS, supporto BitTorrent/Magnet puro in JavaScript (zero dipendenze desktop) e rilevatore opt-in di flussi video non-DRM.

> Progetto open-source indipendente, non affiliato a Google, Mozilla, Brave o piattaforme terze.

## Compatibilità browser
- **Chrome / Brave / Edge / Opera / Vivaldi (Chromium ≥ 121)**
- **Firefox Desktop (Gecko ≥ 128)**, con `browser_specific_settings` e `data_collection_permissions` (`["none"]`) configurati nel `manifest.json`.

## Funzionalità supportate (4 moduli locali)
1. **Intercettazione Download Nativi** *(attiva dopo accettazione ToS)* — cattura i download tramite `downloads.onDeterminingFilename` / `onCreated`, annulla il download nativo (`cancel`/`erase`), sopprime la shelf nativa (`downloads.ui` / `setShelfEnabled`) dove supportato e mostra il progresso sull'Action Icon.
2. **Motore Multi-Connessione HTTP/HTTPS** *(fino a 16 connessioni parallele)* — verifica `Accept-Ranges: bytes`, scarica i segmenti via `fetch()` + `ReadableStream` con retry esponenziale, salva i chunk in `IndexedDB` per pausa/ripresa persistente e ricompone il file in locale.
3. **BitTorrent & Magnet Link** *(100% JavaScript/Web API, zero app esterne)* — parser Bencode + SHA-1 `infoHash` per file `.torrent` e link `magnet:?`, tracker WebSocket (`wss://`) / WebRTC (via `offscreen` su Chrome MV3) e **BEP 19 WebSeeds**, con limite upload e arresto automatico del seeding al 100%.
4. **Media Sniffer Opt-In** *(disattivato di default — `isMediaSnifferEnabled: false`)* — attiva `webRequest.onHeadersReceived` solo su consenso esplicito dell'utente per flussi non cifrati (`mp4`, `webm`, `HLS .m3u8`, `DASH .mpd`), bloccando qualsiasi flusso DRM (`Widevine`, `FairPlay`, `PlayReady`) ed escludendo YouTube nella build Chrome Web Store (`TARGET_STORE=chrome`).

Nessuna telemetria esterna e nessun listener di rete registrato senza attivazione esplicita dell'utente.

## Caratteristiche principali
- **Interfaccia scura moderna** con popup rapido, dashboard completa (coda download, drag-and-drop `.torrent`, Media Sniffer, impostazioni), accettazione iniziale ToS e onboarding guidato.
- **Velocità e affidabilità**: salvataggio incrementale dei chunk in `IndexedDB`, assemblaggio sicuro via `offscreen` (Chrome) o `Blob` URL diretto (Firefox) e gestione persistente della coda al riavvio.
- **Rispetto della privacy**: zero cookie, zero raccolta dati personali, elaborazione interamente locale e codice sorgente leggibile non offuscato.

## Installazione locale (sviluppo)
- **Chromium**: apri `chrome://extensions`, attiva *Modalità sviluppatore* → *Carica estensione non pacchettizzata* sulla cartella estratta (usa `manifest.json`).
- **Firefox**: apri `about:debugging#/runtime/this-firefox` → *Carica componente aggiuntivo temporaneo* → rinomina `manifest.firefox.json` in `manifest.json` (per AMO / Gecko ≥ 128 con `background.scripts`) e selezionalo.
- **Test**: esegui `npm test` nella cartella estratta.

## Conformità Store, GitHub, UE e Leggi Italiane
- **Chrome Web Store**: `downloads`, `downloads.ui`, `storage`, `webRequest` (solo opt-in), `tabs`, `offscreen`, `minimum_chrome_version: "121"`, esclusione automatica di `youtube.com` / `googlevideo.com`; conforme a *Developer Program Policies* e *User Data Policy (Limited Use)*.
- **Firefox Add-ons (AMO)**: `manifest.firefox.json` con `background.scripts` (ESM), `protocol_handlers` (`magnet`), `browser_specific_settings` (`gecko >= 128.0`), CSP restrittiva (`script-src 'self'; object-src 'self'`), zero `eval`/`innerHTML` e `data_collection_permissions` dichiarate (`["none"]`).
- **UE & Italia**: strumento tecnico neutrale (*dual-use*) conforme a **GDPR (Reg. UE 2016/679)**, **Codice Privacy (D.Lgs. 196/2003 mod. D.Lgs. 101/2018)**, **Direttiva ePrivacy (2002/58/CE)**, **DSA (Reg. UE 2022/2065)** come progetto privato non-trader, nonché alla **Legge 22 aprile 1941, n. 633** e alla **Direttiva UE 2019/790** sul diritto d'autore. Vedi [PRIVACY.md](PRIVACY.md) e [privacy.html](privacy.html).

## Licenza
Distribuito sotto licenza [GPL-3.0](LICENSE).
