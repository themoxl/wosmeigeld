# KI-Betrieb

wosmeigeld braucht keine KI. Alle Funktionen zum Erfassen, Importieren,
Planen und Prüfen arbeiten ohne Modell. Die KI ergänzt einige Stellen:
Antworten der Assistentin Thea, Kategorievorschläge für Buchungen,
Bildlesung von Belegen, die Kostenschätzung bei Vorhaben und Erklärungen bei
Vertrags- und Dublettenprüfungen.

Dieses Dokument beschreibt, womit die KI laufen kann, was das für Hardware und
Datenschutz bedeutet und was ohne KI geht. Es ergänzt Leitplanke 6 in
[`docs/THEA.md`](THEA.md): _Funktioniert ohne CUDA und ohne KI._

## 1. Betriebsarten im Überblick

| Betriebsart                             | Womit                                                                                                   | Einschätzung                                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| NVIDIA-Grafikkarte                      | LM Studio oder Ollama (CUDA) auf demselben oder einem anderen Rechner im Heimnetz                       | Schnellste lokale Variante. Die Laufzeitanzeige zeigt Speicher und Auslastung der Karte, wenn das Modell auf dem Rechner der API läuft. |
| Apple Silicon (M1 bis M4)               | LM Studio (MLX oder llama.cpp mit Metal) oder Ollama (Metal)                                            | Gut geeignet für einen Haushalt. Der gemeinsame Arbeitsspeicher bestimmt die mögliche Modellgröße.                                      |
| Nur CPU (NAS, Mini-PC, älterer Rechner) | Ollama oder llama.cpp mit kleinen Modellen                                                              | Funktioniert, ist aber langsam. Für Hintergrundaufträge (Kategorisierung, Dokumente) brauchbar, für Thea-Antworten meist zäh.           |
| Cloud-Dienst, OpenAI-kompatibel         | OpenAI, Mistral, OpenRouter, Groq oder jeder andere Dienst mit `/v1/chat/completions` und API-Schlüssel | Keine eigene Hardware nötig, Kosten je Aufruf. Haushalts- und Gesundheitsdaten verlassen das Heimnetz (Abschnitt 5).                    |
| Anthropic (Claude)                      | Messages-API mit API-Schlüssel                                                                          | Wie Cloud-Dienst; eigener Anbieter in den Einstellungen.                                                                                |
| Ohne KI                                 | Einstellungen › KI › „KI in diesem Haushalt verwenden“ aus                                              | Alles außer den unten genannten KI-Funktionen läuft unverändert (Abschnitt 6).                                                          |

Es gibt keinen stillen Wechsel zwischen Anbietern. Der Haushalt wählt einen,
und nur der wird angesprochen. Fällt er aus, scheitert der Aufruf mit
benanntem Grund.

### Modellgrößen

Für Kategorisierung und Thea eignen sich Modelle, die Werkzeugaufrufe und
strukturierte Ausgabe (JSON-Schema) beherrschen, etwa aus den Familien
Qwen3 und Gemma. Grobe Orientierung:

| Verfügbarer Speicher (VRAM bzw. gemeinsamer Speicher) | Modellklasse (4-Bit-quantisiert)               |
| ----------------------------------------------------- | ---------------------------------------------- |
| 8 GB                                                  | 4B (z. B. Qwen3 4B, Gemma 4B)                  |
| 12 bis 16 GB                                          | 8B (z. B. Qwen3 8B)                            |
| 24 GB                                                 | 14B (z. B. Qwen3 14B)                          |
| 32 GB und mehr                                        | größere Modelle und Mixture-of-Experts-Modelle |

Neben den Gewichten braucht das Kontextfenster Speicher. Ein großes Fenster
kann deshalb an derselben Hardware scheitern wie ein großes Modell. Kleinere
Modelle (4B) schaffen die Kategorisierung ordentlich, für Thea sind 8B oder
mehr empfehlenswert. Verbindliche Messwerte enthält dieses Dokument bewusst
nicht – sie hängen von Quantisierung, Software-Version und Hardware ab.

## 2. Einrichtung

Alles wird unter **Einstellungen › KI** eingestellt. Der Anbieter „Lokal oder
OpenAI-kompatibel“ hat drei Vorlagen. Sie setzen nur die Adresse und die
passenden Hinweise.

Die Bildlesung von Belegen nutzt das gewählte Modell, wenn es Bilder lesen
kann: ein Bildmodell in LM Studio oder ein Cloud-Modell mit Bildeingabe (etwa
Claude), wenn der Haushalt diesen Anbieter gewählt hat. Belegfotos einer
Einreichung liest dann zusätzlich zur Texterkennung jedes Foto das Modell;
seine Werte (Betrag, Datum, Anbieter, Belegart) gelten, die Texterkennung ist
der Rückfall. Gesendet wird je Belegseite ein Bild, keine Diagnose wird
abgefragt. Ohne bildfähiges Modell liest die Texterkennung (Tesseract) die
Belege allein; ein Bildmodell ist keine Voraussetzung.

### LM Studio

- Vorlage **LM Studio**, Adresse `http://<rechner>:1234/v1`.
- Läuft wosmeigeld in Docker und LM Studio auf demselben Rechner:
  `http://host.docker.internal:1234/v1` (die Vorgabe aus `.env.example`).
- Für einen anderen Rechner im Heimnetz in LM Studio „Im lokalen Netzwerk
  bereitstellen“ einschalten.
- Modell und Kontextfenster lassen sich mit **„In LM Studio laden“** direkt aus
  wosmeigeld laden. Das kann nur LM Studio. Ollama und Cloud-Dienste laden
  selbst.

### Ollama

- Vorlage **Ollama**, Adresse `http://<rechner>:11434/v1`.
- Für einen anderen Rechner im Heimnetz Ollama mit `OLLAMA_HOST=0.0.0.0`
  starten.
- Ollama entlädt ein Modell nach einigen Minuten ohne Anfrage und meldet ein
  Kontextfenster nur für laufende Modelle. Deshalb auf dem Ollama-Rechner
  `OLLAMA_CONTEXT_LENGTH` setzen (für Thea mindestens 16384, siehe
  Abschnitt 4) und **denselben Wert** in wosmeigeld unter „Kontext höchstens“
  eintragen. Dann lädt Ollama das Modell beim ersten Aufruf selbst, und
  wosmeigeld rechnet mit dem richtigen Fenster.
- Ob ein Ollama-Modell Bilder lesen kann, meldet die OpenAI-kompatible
  Schnittstelle nicht. Die Bildlesung von Belegen bleibt dann aus; die
  Texterkennung mit Tesseract läuft weiter.

### Eigener Server oder Cloud-Dienst (OpenAI-kompatibel)

- Vorlage **Eigener Server oder Cloud-Dienst (OpenAI-kompatibel)**, dazu die
  Basis-URL des Dienstes, zum Beispiel:

  | Dienst                       | Basis-URL                        |
  | ---------------------------- | -------------------------------- |
  | OpenAI                       | `https://api.openai.com/v1`      |
  | Mistral                      | `https://api.mistral.ai/v1`      |
  | OpenRouter                   | `https://openrouter.ai/api/v1`   |
  | Groq                         | `https://api.groq.com/openai/v1` |
  | vLLM im Heimnetz             | `http://<rechner>:8000/v1`       |
  | llama.cpp-Server im Heimnetz | `http://<rechner>:8080/v1`       |

- Ein **API-Schlüssel** ist freiwillig. Verlangt der Dienst einen, wird er
  unter derselben Vorlage hinterlegt (nur der Owner). Er wird verschlüsselt
  gespeichert, ist an genau diese Adresse gebunden (Schema, Rechner, Port) und
  geht nie an eine andere – auch nicht an die Ersatzadressen, die wosmeigeld
  für LM Studio auf dem eigenen Rechner ausprobiert.
- Bei einem Dienst außerhalb des Heimnetzes wählt wosmeigeld **kein Modell
  selbst**. Die Modellliste eines Cloud-Dienstes enthält teure Modelle und
  solche, die gar nicht chatten (Sprache, Bilder). Ohne ausdrückliche Wahl
  ruft die KI kein Modell auf.
- Das Kontextfenster liest wosmeigeld aus der Modellliste, wenn der Dienst es
  nennt (vLLM, OpenRouter, Groq). OpenAI und Mistral nennen es dort nicht:
  dann unter „Kontext höchstens“ den Wert aus der Modellbeschreibung des
  Anbieters eintragen. Ohne bekanntes Fenster geht kein Aufruf hinaus.

### Anthropic

- Anbieter **Anthropic (Claude)**, API-Schlüssel aus der Anthropic-Konsole
  hinterlegen (nur der Owner), Modell ausdrücklich wählen. Fenster,
  Antwortgrenze und Denkstufen liest wosmeigeld aus der Modellliste.

## 3. Aufteilung: App auf dem NAS, Modell auf dem GPU-Rechner

Eine häufige Aufteilung: wosmeigeld läuft dauerhaft auf einem NAS oder
Heimserver, das Modell auf einem Rechner mit Grafikkarte oder Apple Silicon,
der nicht immer eingeschaltet ist.

- In wosmeigeld die Adresse des Modellrechners im Heimnetz eintragen, etwa
  `http://192.168.0.20:1234/v1` (LM Studio) oder
  `http://ki-rechner:11434/v1` (Ollama). Private Adressen und Rechnernamen im
  Heimnetz gelten als „im Heimnetz“ – es ist keine Bestätigung nötig.
- Die Laufzeitanzeige zeigt dann keine Grafikkarte: die Karte des NAS sagt
  nichts über den Modellrechner aus.
- **Ist der Modellrechner aus**, zeigt Thea „nicht erreichbar“
  (`GET /v1/ai/availability` → `unreachable`, siehe
  [`docs/THEA.md`](THEA.md), Abschnitt 4.6). Die übrige App arbeitet normal
  weiter.
- **KI-Aufträge** (Kategorisierung, Gesundheitsdokumentauswertung, Prüfungen)
  stehen in der Hintergrund-KI-Warteschlange und werden je Haushalt
  nacheinander abgearbeitet. Thea nutzt eine eigene interaktive Warteschlange,
  damit Fragen nicht auf den Abschluss eines langen Batch-Auftrags warten
  müssen. Die tatsächliche Parallelität der Modellaufrufe hängt jedoch auch
  von der Kapazität des Modellservers ab. Ist der
  Modellrechner aus, wenn ein Auftrag an der Reihe ist, endet dieser Auftrag
  mit „nicht erreichbar“ und lässt sich später über „Erneut versuchen“ wieder
  einreihen. Was ohne Modell geht, passiert trotzdem: bekannte Empfänger werden
  zugeordnet, Belege per Texterkennung (Tesseract) gelesen.

## 4. Kontextfenster und kleine Modelle

Jeder Aufruf rechnet sein Antwortbudget aus dem tatsächlich geladenen
Kontextfenster (W). Ein Viertel davon bleibt als Antwortreserve frei
(Einstellung „Antwortreserve“, Vorgabe 25 %). Passt die Eingabe nicht hinein,
geht kein Aufruf hinaus, und die Meldung nennt die Aufteilung.

Thea schickt mit jeder Frage ihren Systemauftrag samt Startkontext
(Datum, Konten, Feldkatalog) und die Beschreibung aller Lesewerkzeuge mit.
Stand dieses Dokuments sind das rund 5.200 Zeichen Systemauftrag und rund
19.400 Zeichen Werkzeugdefinitionen (30 Werkzeuge). Mit dem Startwert von
3 Zeichen je Token sind das etwa 8.200 Token, bevor die erste Frage gestellt
ist; mit gemessenen 4 Zeichen je Token etwa 6.200.

| Kontextfenster  | Für Thea                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------- |
| 8.192           | reicht nicht – Systemauftrag und Werkzeuge allein füllen das Fenster samt Reserve               |
| 16.384          | möglich; Platz für einige Tausend Token Verlauf und Werkzeugergebnisse, es wird früh verdichtet |
| 32.768 und mehr | empfohlen                                                                                       |

Die Kategorisierung braucht deutlich weniger: ihr Auftrag besteht aus der
Kategorienliste und einer Buchung. Ein Vorabtest prüft vor jedem Lauf, ob die
Liste samt Reserve in das geladene Fenster passt.

Die Zahl der Zeichen je Token misst wosmeigeld nach den ersten Aufrufen je
Modell selbst; bis dahin gilt der Startwert aus „Kontext und Budget“.

## 5. Datenschutz bei Cloud-Diensten

Mit Anthropic und mit jeder Adresse außerhalb von Loopback und privatem Netz
gehen die Inhalte eines KI-Aufrufs an einen fremden Dienst: Buchungen,
Vertragsdaten, Dokumenttexte – **auch Gesundheitsdokumente** – und die Fragen
an Thea. Die vorhandene Maskierung einzelner Kontodaten ist keine
Anonymisierung.

- „Im Heimnetz“ sind: `localhost`, Loopback, private Adressbereiche
  (10.x, 172.16–31.x, 192.168.x), Link-local, Tailscale-Adressen (100.64/10),
  `host.docker.internal`, Rechnernamen ohne Punkt sowie Namen auf `.local`,
  `.lan`, `.home`, `.internal`, `.localdomain`, `.home.arpa`, `.fritz.box`.
  Alles andere gilt als außerhalb – auch ein öffentlich klingender Name, den
  ein eigener DNS-Server ins Heimnetz zeigt.
- Die Einstellungsseite sagt deutlich, wenn die Daten das Heimnetz verlassen.
- Ein **neues Ziel außerhalb des Heimnetzes** kann nur der Owner einstellen,
  und nur mit ausdrücklicher Bestätigung. Ohne sie lehnt die API die Änderung
  ab (HTTP 409). Gespeichert wird das bestätigte Ziel mit Zeitpunkt.
- **Bestehende Installationen** laufen unverändert weiter: Wer Claude schon
  gewählt hatte, gilt als bestätigt (er hat den Hinweis beim Wechsel gesehen).
  Eine schon eingetragene entfernte Adresse bleibt wirksam; die
  Einstellungsseite zeigt einen Hinweis, und der Owner kann die Bestätigung
  nachholen. Erst ein Wechsel des Ziels verlangt sie.
- Thea hat keine Websuche. Ein Ausfall des Cloud-Dienstes führt nie zu einem
  Rückfall auf einen anderen Anbieter. Antwortet eine eingetragene Adresse
  nicht, probiert wosmeigeld danach nur die Servervorgabe
  (`LM_STUDIO_BASE_URL`) und LM Studio auf dem eigenen Rechner.
- API-Schlüssel liegen AES-GCM-verschlüsselt in der Datenbank, der Schlüssel
  zum Entschlüsseln wird aus `SUPABASE_JWT_SECRET` abgeleitet. Die Oberfläche
  zeigt nur die letzten Zeichen.

## 6. Ohne KI

Mit ausgeschalteter KI (oder ohne erreichbares Modell) fehlen nur:

- Antworten von Thea (sie zeigt „ausgeschaltet“ bzw. „nicht erreichbar“),
- KI-Kategorievorschläge für Buchungen (Regeln und bekannte Empfänger wirken
  weiter),
- die Bildlesung von Belegen durch ein Modell – die Texterkennung mit
  Tesseract und die Textregeln laufen weiter,
- KI-Erklärungen und -Schätzungen (Kostenschätzung bei Vorhaben,
  Gegenprüfungen bei Verträgen und Dubletten).

Alles andere – Konten, Import, Buchungen, Regeln, Budgets, Verträge,
Erstattungen, Versicherungen, Fristen, Auswertungen, Sicherung – ist davon
unabhängig. Ausgeschaltet spricht wosmeigeld keinen Modellserver an.

## 7. Häufige Meldungen

| Meldung                                           | Bedeutung und Abhilfe                                                                                                                                            |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kontextfenster unbekannt                          | Der Server meldet kein geladenes Fenster (Modell nicht geladen, Ollama hat es entladen, Cloud-Dienst ohne Angabe). Modell laden oder „Kontext höchstens“ setzen. |
| Kein Modell ausgewählt                            | Bei Anthropic und bei Diensten außerhalb des Heimnetzes wählt wosmeigeld kein Modell selbst.                                                                     |
| Kein lesbarer API-Schlüssel / Schlüssel abgelehnt | Der Dienst verweigert die Modellliste (HTTP 401/403). Schlüssel hinterlegen bzw. erneuern.                                                                       |
| Keine Werte einer NVIDIA-Grafikkarte              | Normal ohne NVIDIA-Karte (Apple Silicon, CPU) oder wenn das Modell auf einem anderen Rechner läuft. Kein Fehler.                                                 |
| Modellverwaltung von LM Studio nicht verfügbar    | „In LM Studio laden“ geht nur mit LM Studio. Bei Ollama und Cloud-Diensten wird im Server selbst geladen.                                                        |
