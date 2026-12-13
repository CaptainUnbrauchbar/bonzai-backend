# Bonzai Backend (Drucker-Bridge)

Bridge auf einem Raspberry Pi 3 zwischen den beiden PWAs (`../printing-queue-app`, `../inventory-app`) und einem
Bambu Lab P2S mit AMS. Teil des Hauptprojekts im übergeordneten Ordner (`../`, Repo `bye-bye-bambu`), dort als
Submodul eingebunden.

> **Status (2026-12-13):** Planung, noch kein Code. Tech-Stack und Architektur sind noch nicht entschieden – siehe
> `../docs/SCOPE_REVIEW.md`, Abschnitt „Offene Entscheidungen“. Erst nach diesen Entscheidungen Code anlegen.

## Wo was steht

- `docs/PROJECT_SCOPE.md` – ursprünglicher Scope (Vision, Hardware- und Protokoll-Vorgaben, Module, Phasen).
- `../docs/SCOPE_REVIEW.md` – Prüfung des Scopes: Korrekturen, Lücken, Empfehlungen, offene Entscheidungen.
- `../docs/ARCHITECTURE.md` – was in welches Repo gehört, Datenhoheit, Schnittstellen.
- `../docs/OPEN_SOURCE.md` – Arbeitspakete und was davon schon öffentlich existiert.
- Arbeitspakete als Issues: https://github.com/CaptainUnbrauchbar/bye-bye-bambu/issues

## Arbeitsweise

- Mit dem Nutzer Deutsch sprechen.
- Entwicklungsrechner: Windows 11, Zielsystem: Raspberry Pi OS (64 Bit). Skripte müssen auf beiden laufen.
- Bestehende Open-Source-Bausteine gehen vor Eigenbau; Lizenzregeln dazu in `../docs/OPEN_SOURCE.md`
  (kein Code aus AGPL-/GPL-Projekten oder Projekten ohne Lizenz übernehmen, solange dieses Repo unter MIT steht).
- Zugangsdaten des Druckers (IP, Seriennummer, Access Code) nur über `.env`, nie ins Repo.
- Verbindliche Hardware- und Protokoll-Vorgaben: `docs/PROJECT_SCOPE.md`, Abschnitt 4, mit den Korrekturen aus
  `../docs/SCOPE_REVIEW.md`. Die Plattenfreigabe zwischen zwei Drucken darf nie umgangen werden.
