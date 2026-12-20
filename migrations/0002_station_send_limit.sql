-- How many counted transmissions a station may send per day. NULL: the usual limit.
ALTER TABLE stations ADD COLUMN sends_per_day INTEGER CHECK (sends_per_day > 0);
