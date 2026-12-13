# Bonzai Backend (Drucker-Bridge)

Lokale Bridge zwischen den Web-Apps und einem Bambu Lab P2S mit AMS. Sie läuft auf einem Raspberry Pi im Heimnetz,
spricht MQTT und FTPS mit dem Drucker, liest die NFC-Tags der Filamentspulen und stellt den Apps eine REST- und
WebSocket-Schnittstelle bereit – ohne Bambu Cloud und ohne die Bambu-Handy-App.

> **Status:** Planung, noch kein Code. Der Scope steht in [docs/PROJECT_SCOPE.md](docs/PROJECT_SCOPE.md); die Prüfung
> dazu, die Zielarchitektur und die Arbeitspakete liegen im Hauptprojekt
> [bye-bye-bambu](https://github.com/CaptainUnbrauchbar/bye-bye-bambu) unter `docs/`.

## Einordnung

Dieses Repository ist das Backend des Projekts **bye-bye-bambu** und dort als Git-Submodul eingebunden. Die
Oberflächen sind zwei eigene Apps:

- [printing-queue-app](https://github.com/CaptainUnbrauchbar/printing-queue-app) – Druckaufträge und (geplant) die
  Druckeransicht
- [inventory-app](https://github.com/CaptainUnbrauchbar/inventory-app) – Inventar mit den Filamentspulen

## Was hierher gehört

- Verbindung zum Drucker (MQTT, FTPS), Zustandsmodell, Steuerbefehle
- Maschinen-Warteschlange mit Plattenfreigabe, Auswertung von `.gcode.3mf`, AMS-Zuordnung
- NFC-Leser am Pi, Zuordnung Tag → Spule, Schreiben der Filamentdaten ins AMS
- Upload-Endpunkt für OrcaSlicer, Konfiguration für den Kamera-Proxy (go2rtc)
- Einrichtung und Betrieb auf dem Pi

Nicht hierher: Oberflächen, Spulen-Stammdaten (Inventar-App) und Aufträge von Freunden (Druckwarteschlange).

## Lizenz

[MIT](LICENSE) © 2026 Florian Frankreiter
