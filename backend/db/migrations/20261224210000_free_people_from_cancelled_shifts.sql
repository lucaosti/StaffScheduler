-- migrate:up

-- Cancelling a shift now cancels its open assignments. This does the same for
-- the shifts cancelled before.
UPDATE shift_assignments sa
  JOIN shifts s ON s.id = sa.shift_id
   SET sa.status = 'cancelled'
 WHERE s.status = 'cancelled' AND sa.status IN ('pending', 'confirmed');

-- migrate:down

-- Which assignments were open is not recorded, so they stay cancelled.
SELECT 1;
