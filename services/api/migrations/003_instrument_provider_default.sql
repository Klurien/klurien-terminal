-- Provider routing is decided per asset class in the API, not by a single
-- catalog-wide default. Keep the column as an explicit routing hint.
ALTER TABLE instruments ALTER COLUMN provider SET DEFAULT 'multi';
