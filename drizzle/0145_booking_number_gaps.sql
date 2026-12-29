-- In ein Folgejahr übernommene Buchungen behalten ihre Buchungsnummer. Erreichte der
-- Zähler des Zielbuchs eine solche Nummer, scheiterte dort jede weitere Buchung an der
-- Eindeutigkeit. Bereits vergebene Nummern werden jetzt übersprungen.
CREATE OR REPLACE FUNCTION allocate_cashbook_booking_number() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE counter integer; prefix text; digits integer; booking_year text; code text;
BEGIN
 IF TG_OP='UPDATE' AND OLD.state='posted' THEN
  IF NEW.booking_number IS DISTINCT FROM OLD.booking_number THEN RAISE EXCEPTION 'Die Buchungsnummer ist unveränderlich.'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.state='posted' THEN
  LOOP
   UPDATE cashbooks SET next_booking_number=next_booking_number+1 WHERE id=NEW.cashbook_id
    RETURNING next_booking_number-1,coalesce(config->'bookingNumbering'->>'prefix','B'),coalesce((config->'bookingNumbering'->>'digits')::integer,4),CASE WHEN nullif(trim(config->'bookingNumbering'->>'year'),'') IS NOT NULL THEN year::text END,nullif(trim(config->'bookingNumbering'->>'code'),'') INTO counter,prefix,digits,booking_year,code;
   NEW.booking_number:=trim(prefix)||'-'||lpad(counter::text,greatest(digits,length(counter::text)),'0')||coalesce('-'||booking_year,'')||coalesce('-'||code,'');
   EXIT WHEN NEW.booking_number IS NULL OR NOT EXISTS (SELECT 1 FROM cashbook_entries WHERE cashbook_id=NEW.cashbook_id AND booking_number=NEW.booking_number);
  END LOOP;
 ELSIF NEW.booking_number IS NOT NULL THEN RAISE EXCEPTION 'Buchungsnummern werden erst beim verbindlichen Buchen vergeben.';
 END IF;
 RETURN NEW;
END $$;
