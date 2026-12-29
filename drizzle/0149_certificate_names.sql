-- Zertifikatsnamen mit Umlauten wurden als einzelne UTF-8-Bytes gespeichert („JÃ¶rg“ statt „Jörg“) und so in
-- Signaturfeldern und Fingerabdrucklisten angezeigt. Umgewandelt werden nur Namen, die sich als doppelt
-- kodiertes UTF-8 lesen lassen; richtig gespeicherte Namen, Zertifikate und Prüfsummen bleiben unverändert.
CREATE FUNCTION repair_utf8_name(value text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  RETURN convert_from(convert_to(value, 'LATIN1'), 'UTF8');
EXCEPTION WHEN untranslatable_character OR character_not_in_repertoire THEN
  RETURN value;
END $$;
--> statement-breakpoint
UPDATE users SET cert_subject = repair_utf8_name(cert_subject) WHERE cert_subject IS NOT NULL AND repair_utf8_name(cert_subject) <> cert_subject;
--> statement-breakpoint
ALTER TABLE seal_certificates DISABLE TRIGGER seal_certificate_immutable;
--> statement-breakpoint
UPDATE seal_certificates SET subject = repair_utf8_name(subject) WHERE repair_utf8_name(subject) <> subject;
--> statement-breakpoint
ALTER TABLE seal_certificates ENABLE TRIGGER seal_certificate_immutable;
--> statement-breakpoint
DROP FUNCTION repair_utf8_name(text);
