-- Runs once, the first time the Postgres volume is created.
-- HAPI FHIR gets its own database so its tables never mix with ClinicFlow's.
CREATE DATABASE hapi;
