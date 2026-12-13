# Project Scope: Lokale 3D-Druck-Queue & AMS-Filament-Steuerung (Bambu Lab P2S)

## 1. Projekt-Vision & Ziel
Dieses Projekt erweitert eine bestehende, selbst entwickelte **Progressive Web App (PWA)** (aktuell: Drucker-Queue) zu einer **100 % lokalen, herstellerunabhängigen Steuerzentrale** für einen **Bambu Lab P2S** inklusive **AMS** und **OrcaSlicer**.

**Kernziele:**
- Vollständige Unabhängigkeit von der Bambu Cloud und der Bambu Handy App.
- Zuverlässige Druck-Warteschlange (Queue) mit automatischem Upload, Live-Telemetrie und Sicherheitsfreigabe zwischen Druckjobs.
- Eigenes NFC-basiertes Filament- und Restmengen-Management für Drittanbieter-Spulen mit automatischer Synchronisierung ins AMS.
- Nahtloser Workflow aus **OrcaSlicer** direkt in die eigene PWA-Queue.

**Arbeitsweise:**
- Dieses Repository ist mit inventory-app ("C:\Users\daflo\Projects\bye-bye-bambu\inventory-app") und printing-queue-app ("C:\Users\daflo\Projects\bye-bye-bambu\printing-queue-app") verwandt welche das front-end darstellen. 
- Arbeite in einem sauberen GIT-Workflow, committe regelmäßig ohne nachzufragen (wenn es sinn ergibt) und schlage an sinnvollen milestones tags/releases vor.
- Diese sind keineswegs fertig und müssen noch erweitert werden um dieses feature-scope zu erfüllen. 
- Dir ist es gestattet in allen 3 Repositories zu arbeiten, für komplexe Aufgaben die über kleine Anpassungen hinaus gehen erzeuge Subagents in den jeweiligen Unterordnern und lass sie gezielt die Änderungen einpflegen. Du trägst weiterhin die Entscheidungsgewalt.

---

## 2. System-Architektur & Hardware-Kontext

Da Browser (PWA) aus Sicherheitsgründen keine direkten TCP/TLS-Verbindungen zu Implicit FTPS (Port 990) oder MQTTS (Port 8883) mit selbstsignierten Zertifikaten aufbauen können, übernimmt ein **Raspberry Pi 3** im lokalen Heimnetzwerk die Rolle der zentralen **Bridge**.

**Kommunikationsfluss:**
```text
[OrcaSlicer] ──(HTTP Upload API)──┐
                                  ▼
[PWA Frontend] ◄─(REST / WS)─► [Raspberry Pi 3 Bridge] ◄─(WLAN via Router)─► [Bambu Lab P2S + AMS]
                                  ▲                          │
                                  │ (GPIO I²C / USB)         ├─ MQTTS (Port 8883): Status & Steuerung
                                  ▼                          ├─ Implicit FTPS (Port 990): Dateiupload
                         [13,56 MHz NFC Reader]              └─ RTSPS (Port 322): Live-Kamera
```

**Hardware-Komponenten:**
- **Drucker:** Bambu Lab P2S + AMS (ausschließlich per WLAN im Heimnetz, kein Ethernet-Port; feste IP im Router).
- **Server/Bridge:** Raspberry Pi 3 (per LAN/WLAN im selben Netz; begrenzte CPU/RAM-Ressourcen beachten).
- **NFC-Hardware:** Externer 13,56-MHz Reader/Writer am Pi 3 (ACR1552U-M1 Modul).
- **NFC-Tags:** Beschreibbare **NTAG215** Sticker auf Drittanbieter-Spulen.
- **Fernzugriff (Infrastruktur-Ebene):** Über lokales VPN (z. B. Tailscale / WireGuard auf dem Pi) – keine eigene Cloud-Exposition im App-Code erforderlich.

---

## 3. Tech-Stack (Vom Projektinhaber ausfüllen)
- **PWA Frontend:** `[TODO: z. B. React / Vue / Svelte / Vanilla TS + Vite]`
- **Pi 3 Backend / Bridge:** `[TODO: z. B. Node.js (TypeScript) oder Python (FastAPI)]`
- **Datenbank (lokal auf Pi 3):** `[TODO: z. B. SQLite / PostgreSQL / bestehende DB]`
- **Kamera-Proxy:** `go2rtc` (empfohlen wegen geringer CPU-Last auf dem Pi 3)
- **Slicer:** OrcaSlicer

---

## 4. Kritische Hardware- & Protokoll-Constraints (MUST READ für KI-Agenten)

Jede Implementierung MUSS diese technischen Rahmenbedingungen einhalten. Verstöße führen zu Fehlfunktionen am realen Drucker:

1. **Drucker-Modus (Voraussetzung):**
   - Der P2S läuft zwingend im **LAN-Only-Modus + Entwicklermodus (Developer Mode)**. Ohne Entwicklermodus lehnt der P2S alle schreibenden MQTT-Befehle ab.
2. **FTPS-Upload (Port 990 – P2S-Besonderheiten):**
   - Protokoll: **Implicit FTPS (TLS)** auf Port `990`, Benutzer `bblp`, Passwort = 8-stelliger `Access Code`, Self-Signed-Zertifikat ignorieren.
   - **TLS Session Reuse Pflicht:** Der P2S erzwingt TLS Session Reuse für den FTP-Datenkanal. Standard-FTP-Clients ohne Session-Reuse-Support schlagen fehl (bei Bedarf gepatchte FTPS-Implementierung oder `curl --ftp-ssl --insecure` als Referenz nutzen).
   - **USB-Stick-Zwang:** Der FTPS-Server des P2S schreibt ausschließlich auf einen eingesteckten externen **USB-Stick** (Root-Verzeichnis), nicht auf den internen 8-GB-eMMC (sonst FTP-Fehler `553`).
3. **Dateiformat (`.gcode.3mf` statt rohem `.gcode`):**
   - Primäres Format für Druckjobs ist zwingend **`.gcode.3mf`** (geslicter Export aus OrcaSlicer), gestartet über den MQTT-Befehl `project_file` (mit `param: "Metadata/plate_1.gcode"` und `url: "ftp:///dateiname.gcode.3mf"`).
   - Rohes `.gcode` (`gcode_file`) wird auf aktuellen Firmwares oft ignoriert und unterstützt kein AMS-Mapping.
   - Einzelne G-Code-Befehle (z. B. Heizen, Homen) laufen über den MQTT-Befehl `gcode_line`.
4. **MQTT-Kommunikation (Port 8883):**
   - Protokoll: **MQTTS (TLS)**, Port `8883`, Benutzer `bblp`, Passwort = `Access Code`, Self-Signed-Zertifikat ignorieren.
   - Publish (Befehle): `device/{SERIAL_NUMBER}/request`
   - Subscribe (Status): `device/{SERIAL_NUMBER}/report`
5. **AMS-RFID-Restriktion (Bambu RSA-2048):**
   - Der eingebaute RFID-Leser des AMS akzeptiert ausschließlich kryptografisch signierte Original-Bambu-Tags. Fremd-Tags werden ignoriert (`tag_uid` bleibt leer).
   - **Lösung:** Drittanbieter-Spulen werden ausschließlich über den externen NFC-Scanner am Pi 3 erkannt und per MQTT-Befehl **`ams_filament_setting`** (Material, Hex-Farbe inkl. Alpha `RRGGBBAA`, Min/Max-Temp, K-Faktor) ins AMS geschrieben.
6. **Raspberry Pi 3 Performance-Limit:**
   - **Kein Video-Transcoding (kein FFmpeg-Re-Encoding)** auf dem Pi 3. Der 1080p/30FPS RTSPS-Stream des P2S (Port `322`) muss per Passthrough (z. B. `go2rtc` → WebRTC/MSE) an die PWA durchgereicht werden.
7. **Sicherheits-Gate in der Druck-Queue (Pflicht):**
   - Wenn `print.gcode_state` auf `FINISH` (oder `FAILED`) wechselt, darf die Queue **NIEMALS** automatisch den nächsten Druckjob starten.
   - Es ist zwingend ein manueller Zwischenstatus (z. B. `WAITING_FOR_PLATE_CLEAR`) erforderlich, der erst nach expliziter Benutzerbestätigung in der PWA den nächsten Job freigibt.

---

## 5. Funktionaler Scope (Feature-Module)

### Modul 1: Drucker-Bridge & Live-Telemetrie
- Stabile, automatisch wiederverbindende MQTTS-Verbindung zum P2S.
- Echtzeit-Weiterleitung relevanter Telemetrie an die PWA (per WebSocket/SSE):
  - Status (`gcode_state`: `IDLE`, `PREPARE`, `RUNNING`, `PAUSE`, `FINISH`, `FAILED`)
  - Fortschritt (`mc_percent`), Restzeit (`mc_remaining_time`), aktuelle/gesamte Layer
  - Temperaturen (Düse, Druckbett, Bauraum) & Lüfterdrehzahlen
  - AMS-Live-Zustand (alle Slots: geladenes Filament, Farbe, Material, Temperatur, Luftfeuchtigkeit, aktiver Slot)
  - HMS-Fehlermeldungen & Warnungen
- Drucksteuerung aus der PWA:
  - Pause, Fortsetzen, Abbrechen
  - Geschwindigkeitsprofile (Silent, Standard, Sport, Ludicrous)
  - Bauraumlicht, Temperaturen, Lüfter, Achsen-Steuerung/Homing, manuelle `gcode_line`
  - **Objekte überspringen (Skip Objects)** während laufender Mehrfachdrucke

### Modul 2: Druck-Warteschlange (Queue) & Datei-Pipeline
- Upload und Verwaltung von `.gcode.3mf`-Dateien in der Queue (Reihenfolge ändern, pausieren, löschen, neu einreihen).
- **Metadaten-Extraktion** beim Upload aus der `.gcode.3mf` (ZIP):
  - Vorschaubild (Thumbnail)
  - Geschätzte Druckzeit
  - Benötigte Filamente (Material, Farbe, exakter geschätzter **Gramm-Verbrauch** pro Filament)
- **Pre-Flight-Check & AMS-Mapping:**
  - Automatischer Abgleich der im Job benötigten Filamente mit den aktuell geladenen AMS-Slots.
  - Generierung des korrekten `ams_mapping`-Arrays (bzw. `use_ams: false` bei externer Spule) vor dem Start.
- **Job-Ausführung:** FTPS-Upload auf den P2S-USB-Stick → MQTT `project_file`-Startbefehl → Überwachung bis Abschluss → Sicherheits-Gate (`WAITING_FOR_PLATE_CLEAR`).
- **Druckhistorie:** Protokollierung abgeschlossener/abgebrochener Drucke inkl. Dauer, Status und verbrauchter Filamentmenge.

### Modul 3: NFC-Spulen- & Filament-Management
- **Hybride Tag-Strategie (OpenSpool + UID):**
  - Jeder NTAG215/216-Sticker wird über seine eindeutige Hardware-**UID** einem konkreten Spulen-Datensatz in der lokalen DB zugeordnet (unterscheidet auch identische Spulen und trackt Restgewicht).
  - Zusätzlich werden Stammdaten als NDEF (`application/json`) im offenen **OpenSpool-Format** (`protocol`, `version`, `type`, `color_hex`, `brand`, `min_temp`, `max_temp`) auf den Tag geschrieben (niemals Hardware-Lock/Schreibschutz setzen!).
- **Lesen & Beschreiben über den Pi-Scanner:**
  - Unbekannte UID beim Scan → PWA öffnet Dialog zum Anlegen der Spule und optionalen Beschreiben des Stickers im OpenSpool-Format.
  - Bekannte Spule beim Scan → Auswahl des Ziel-AMS-Slots oder automatische Zuweisung.
- **Auto-Slot-Erkennung (Komfort-Feature):**
  - Scan einer Spule am Pi-Reader öffnet ein kurzes Zeitfenster (z. B. 30–60 s). Erkennt die Bridge über MQTT, dass physisch ein Filament in einen bestimmten AMS-Slot eingeschoben wird, weist sie die gescannte Spule automatisch zu und sendet `ams_filament_setting` an den P2S.
- **Exaktes Restmengen-Tracking:**
  - Nach Beendigung eines Druckjobs (oder proportional bei Abbruch) wird der exakte Gramm-Verbrauch aus den `.gcode.3mf`-Metadaten automatisch vom Restgewicht der genutzten Spule(n) in der DB abgezogen.
- **Optional (Android Web NFC):** Zusätzliche Scan-/Schreibmöglichkeit direkt über die PWA auf Android-Geräten (Fallback für iOS: QR-Codes oder Pi-Scanner).

### Modul 4: OrcaSlicer-Integration
- Bereitstellung eines lokalen Upload-Endpoints (kompatibel zur **OctoPrint- oder Moonraker-API**), damit in OrcaSlicer der „Drucken / Hochladen“-Button genutzt werden kann.
- Hochgeladene `.gcode.3mf`-Dateien landen automatisch als neuer Eintrag in der PWA-Queue statt den Druck blind sofort zu starten.

### Modul 5: Live-Kamera & Push-Benachrichtigungen
- Einbettung des lokalen P2S-Kamerastreams (RTSPS Port `322`) über `go2rtc` (WebRTC/MSE) direkt in die PWA.
- **Web Push Notifications** an verbundene PWA-Clients bei: Druck fertig (inkl. Aufforderung zum Platte-Räumen), Pause/Filamentwechsel, HMS-Fehler.

---

## 6. Konzeptuelles Datenmodell

| Entität | Kernfelder |
| :--- | :--- |
| **`Printer`** | `id`, `name`, `ip`, `serial_number`, `access_code` (nur über ENV/Secrets!), `ams_count`, `status_cache` |
| **`Spool`** | `id`, `nfc_uid` (unique), `brand`, `material` (PLA/PETG/etc.), `color_hex`, `min_temp`, `max_temp`, `initial_weight_g`, `remaining_weight_g`, `spool_weight_g`, `notes`, `archived` |
| **`AmsSlot`** | `ams_index`, `slot_index`, `spool_id` (nullable FK → `Spool`), `is_bambu_rfid`, `reported_material`, `reported_color`, `humidity` |
| **`PrintJob`** | `id`, `filename`, `file_path`, `thumbnail_path`, `queue_position`, `status` (`QUEUED`, `UPLOADING`, `PRINTING`, `PAUSED`, `WAITING_FOR_PLATE_CLEAR`, `COMPLETED`, `FAILED`, `CANCELLED`), `estimated_time_s`, `required_filaments_json`, `ams_mapping_json`, `bed_leveling`, `flow_cali`, `timelapse`, `created_at`, `started_at`, `finished_at` |

---

## 7. Empfohlene Umsetzungsphasen (Roadmap)

KI-Agenten sollen inkrementell entlang dieser Phasen arbeiten und keine späteren Phasen vorab überkonstruieren:

- **Phase 1 – Fundament & Read-Only Bridge:**
  - Lokale Bridge auf dem Pi 3 aufsetzen, MQTTS-Client implementieren, Live-Status (Drucker + AMS) per WebSocket an die bestehende PWA streamen.
  - Mock-Modus für Drucker-Events bauen, damit Entwicklung/Tests ohne laufenden P2S möglich sind.
- **Phase 2 – Sicherer Druck-Workflow (Queue + FTPS):**
  - `.gcode.3mf`-Parser (Thumbnail, Zeit, Filamentbedarf), Implicit-FTPS-Uploader (mit TLS Session Reuse) auf USB-Stick, `project_file`-Startbefehl, AMS-Mapping-UI und zwingendes `WAITING_FOR_PLATE_CLEAR`-Sicherheits-Gate.
- **Phase 3 – NFC-Spulenverwaltung & AMS-Sync:**
  - Abstrakte NFC-Treiber-Schicht (für PN532 I²C / USB PC-SC), Spulen-CRUD in DB, Lesen/Schreiben von OpenSpool-NDEF-Tags, Auto-Slot-Erkennung, Push via `ams_filament_setting`, automatischer Gramm-Abzug nach Druckende.
- **Phase 4 – Komfort & Vollausbau:**
  - OrcaSlicer-Upload-Endpoint (OctoPrint/Moonraker-Kompatibilität), Kamera-Integration via `go2rtc`, Skip Objects, vollständige manuelle Druckersteuerung & Web Push Notifications.

---

## 8. Explizit Out of Scope (Nicht implementieren)
- Keine Anbindung an Bambu Cloud APIs, Bambu Connect oder MakerWorld.
- Keine Versuche, Bambu-Lab-RSA-Signaturen zu knacken oder Original-Tags zu klonen.
- Kein Slicing (STL/3MF → G-Code) auf dem Raspberry Pi 3.
- Kein serverseitiges Video-Transcoding auf dem Raspberry Pi 3.
- Kein automatisches Fortfahren der Druck-Queue ohne manuelle Bestätigung einer leeren Druckplatte.

---

## 9. Verbindliche Entwicklungsregeln für KI-Agenten
- **Entkoppelte Architektur (Adapter-Pattern):** Hardware- und Protokollzugriffe strikt in austauschbare Services kapseln (`PrinterService` für MQTT/FTPS, `NfcService` für PN532/PC-SC, `QueueService`, `SpoolService`).
- **Mock-Fähigkeit:** Sowohl `PrinterService` als auch `NfcService` müssen über eine Umgebungsvariable (`MOCK_HARDWARE=true`) simulierbar sein, damit Frontend- und Queue-Logik am Entwicklungsrechner ohne Pi/P2S getestet werden können.
- **Secrets & Konfiguration:** IP-Adresse, Seriennummer (`SN`) und `Access Code` dürfen niemals im Code oder Git-Repository landen – ausschließlich über `.env` / lokale Konfiguration laden.
- **Resilienz:** Die Bridge muss Netzwerkabbrüche (WLAN-Aussetzer des P2S, Neustart des Druckers) sauber abfangen, automatisch reconnecten und den aktuellen Druckerzustand nach Reconnect neu synchronisieren (`pushall`).
- **Ressourcenschonung:** Code auf dem Raspberry Pi 3 sparsam in RAM und CPU halten (Streaming für `.gcode.3mf`-Uploads nutzen statt große Dateien komplett in den Arbeitsspeicher zu laden).