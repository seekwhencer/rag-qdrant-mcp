-- Bild-Analyse: Detailgrad pro Zeile (Re-Analyse mit erhoehtem Detailgrad).
--
-- `analysis_detail` steuert, wie ausfuehrlich das Vision-Modell ein Bild
-- beschreibt (gesetzt ueber POST /api/images/reanalyze { detail }):
--   - NULL / 'standard'  → Default-Prompt + konfiguriertes analysisMaxTokens
--   - 'detailed'         → Prompt-Zusatz (ausfuerlicher) + 2x max_tokens
--   - 'exhaustive'       → Prompt-Zusatz (maximal ausfuerlich) + 4x max_tokens
-- Der Wert bleibt nach Abschluss erhalten (Nachvollziehbarkeit) und wird
-- beim naechsten Re-Enqueue (Datei-Neuverarbeitung) mit einer neuen Zeile
-- neu angelegt (NULL = standard).

ALTER TABLE image_analyses
    ADD COLUMN analysis_detail VARCHAR(16) NULL;