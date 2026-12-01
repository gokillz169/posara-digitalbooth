-- ==============================================================================
-- POSARA DIGITAL BOOTH - SUPABASE POSTGRESQL SCHEMA & HARDENED RLS POLICIES
-- ==============================================================================

-- 1. Table: user_plans (Mengelola kuota kredit dan tier langganan pengguna)
CREATE TABLE IF NOT EXISTS public.user_plans (
    id TEXT PRIMARY KEY, -- Menggunakan Supabase Auth UID
    user_id TEXT,
    email TEXT,
    plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'weekend', 'creator', 'studio')),
    credits_total INTEGER NOT NULL DEFAULT 20,
    credits_remaining INTEGER NOT NULL DEFAULT 20 CHECK (credits_remaining >= 0),
    cycle_key TEXT NOT NULL DEFAULT to_char(CURRENT_DATE, 'YYYY-MM'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- 2. Table: upgrade_requests (Transaksi order, QRIS & Payment Gateway Invoice)
CREATE TABLE IF NOT EXISTS public.upgrade_requests (
    request_id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    email TEXT NOT NULL,
    display_name TEXT DEFAULT 'Pengguna POSARA',
    requested_plan TEXT NOT NULL CHECK (requested_plan IN ('weekend', 'creator', 'studio')),
    billing_cycle TEXT NOT NULL CHECK (billing_cycle IN ('once', 'monthly', 'yearly')),
    amount_idr INTEGER NOT NULL CHECK (amount_idr > 0),
    reference_code TEXT NOT NULL,
    invoice_number TEXT NOT NULL,
    payment_note TEXT DEFAULT '',
    payment_method TEXT DEFAULT 'midtrans',
    midtrans_transaction_id TEXT DEFAULT '',
    midtrans_payment_type TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'paid')),
    reviewed_by_email TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- Migration aman untuk database yang sudah pernah dibuat sebelum Midtrans aktif.
ALTER TABLE public.upgrade_requests ADD COLUMN IF NOT EXISTS midtrans_transaction_id TEXT DEFAULT '';
ALTER TABLE public.upgrade_requests ADD COLUMN IF NOT EXISTS midtrans_payment_type TEXT DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS upgrade_requests_midtrans_transaction_id_unique
  ON public.upgrade_requests (midtrans_transaction_id)
  WHERE midtrans_transaction_id IS NOT NULL AND midtrans_transaction_id <> '';

-- 3. Table: visitor_feedback (Pesan dan kesan pengunjung untuk evaluasi)
CREATE TABLE IF NOT EXISTS public.visitor_feedback (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL DEFAULT 'Pengunjung' CHECK (char_length(name) <= 80),
    message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 1000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- 4. Table: booth_settings (Konfigurasi Kiosk, PIN, Watermark, & Event Branding)
CREATE TABLE IF NOT EXISTS public.booth_settings (
    id TEXT PRIMARY KEY DEFAULT 'main',
    owner_uid TEXT,
    owner_email TEXT DEFAULT 'mutawakkils16@gmail.com',
    auto_reset_enabled BOOLEAN NOT NULL DEFAULT false,
    custom_watermark_enabled BOOLEAN NOT NULL DEFAULT false,
    watermark_text TEXT NOT NULL DEFAULT '',
    kiosk_pin TEXT CHECK (kiosk_pin IS NULL OR kiosk_pin ~ '^[0-9]{4,6}$'),
    qris_merchant_string TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- No default booth row or PIN is seeded. Provision booth_settings manually with a strong PIN
-- through a protected deployment process before enabling kiosk mode.
ALTER TABLE public.booth_settings
  ALTER COLUMN owner_email DROP DEFAULT,
  ALTER COLUMN kiosk_pin DROP DEFAULT;

-- Existing installations: remove known bootstrap PIN and force explicit provisioning.
UPDATE public.booth_settings
SET kiosk_pin = NULL
WHERE id = 'main' AND kiosk_pin = '2025';

-- ==============================================================================
-- HELPER FUNCTIONS & PUBLIC SAFE VIEW (NO PIN / OWNER EMAIL EXPOSURE)
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.is_posara_owner()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (auth.jwt() ->> 'email') IS NOT NULL
    AND lower(auth.jwt() ->> 'email') = lower(
      COALESCE((SELECT owner_email FROM public.booth_settings WHERE id = 'main' LIMIT 1), 'mutawakkils16@gmail.com')
    ),
    false
  );
$$;

-- Public View untuk konfigurasi booth tanpa mengekspos kiosk_pin maupun owner_email
CREATE OR REPLACE VIEW public.public_booth_config AS
SELECT
  id,
  auto_reset_enabled,
  custom_watermark_enabled,
  watermark_text,
  qris_merchant_string
FROM public.booth_settings
WHERE id = 'main';

GRANT SELECT ON public.public_booth_config TO anon, authenticated;

-- RPC aman untuk memverifikasi PIN Kiosk tanpa membocorkan nilai PIN ke client
CREATE OR REPLACE FUNCTION public.verify_kiosk_pin_rpc(input_pin TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  stored_pin TEXT;
BEGIN
  IF input_pin IS NULL OR input_pin !~ '^[0-9]{4,6}$' THEN
    RETURN false;
  END IF;
  SELECT kiosk_pin INTO stored_pin FROM public.booth_settings WHERE id = 'main' LIMIT 1;
  RETURN stored_pin IS NOT NULL AND trim(input_pin) = trim(stored_pin);
END;
$$;

GRANT EXECUTE ON FUNCTION public.verify_kiosk_pin_rpc(TEXT) TO anon, authenticated;

-- Trigger anti-privilege-escalation pada user_plans:
-- Client biasa tidak boleh mengubah plan, credits_total, atau menambah credits_remaining.
CREATE OR REPLACE FUNCTION public.prevent_client_plan_tampering()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Hanya service_role (backend/webhook) atau owner yang boleh mengubah plan / menambah kredit
  IF current_setting('request.jwt.claim.role', true) = 'service_role' OR public.is_posara_owner() THEN
    RETURN NEW;
  END IF;

  IF NEW.plan IS DISTINCT FROM OLD.plan THEN
    RAISE EXCEPTION 'Unauthorized: plan tier hanya dapat diubah melalui pembayaran terverifikasi.';
  END IF;

  IF NEW.credits_total IS DISTINCT FROM OLD.credits_total THEN
    RAISE EXCEPTION 'Unauthorized: credits_total tidak dapat diubah dari client.';
  END IF;

  -- Izinkan reset siklus bulanan khusus untuk paket free saat bulan berganti
  IF OLD.plan = 'free' AND NEW.cycle_key > OLD.cycle_key THEN
    IF NEW.credits_remaining > 20 THEN
      RAISE EXCEPTION 'Unauthorized: batas kredit gratis bulanan adalah 20.';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.credits_remaining > OLD.credits_remaining THEN
    RAISE EXCEPTION 'Unauthorized: sisa kredit tidak dapat ditambah dari client.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_client_plan_tampering ON public.user_plans;
CREATE TRIGGER trg_prevent_client_plan_tampering
  BEFORE UPDATE ON public.user_plans
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_client_plan_tampering();

-- ==============================================================================
-- HARDENED ROW LEVEL SECURITY (RLS) POLICIES
-- ==============================================================================

ALTER TABLE public.user_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upgrade_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booth_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.visitor_feedback ENABLE ROW LEVEL SECURITY;

-- 1. booth_settings: HANYA Owner yang boleh membaca/mengubah tabel penuh (termasuk kiosk_pin)
DROP POLICY IF EXISTS "Public can view booth settings" ON public.booth_settings;
DROP POLICY IF EXISTS "Owner can update booth settings" ON public.booth_settings;
DROP POLICY IF EXISTS "Allow public all on booth_settings" ON public.booth_settings;
DROP POLICY IF EXISTS "Owner only select booth_settings" ON public.booth_settings;
DROP POLICY IF EXISTS "Owner only modify booth_settings" ON public.booth_settings;

CREATE POLICY "Owner only select booth_settings"
ON public.booth_settings FOR SELECT
TO authenticated
USING (public.is_posara_owner());

CREATE POLICY "Owner only modify booth_settings"
ON public.booth_settings FOR ALL
TO authenticated
USING (public.is_posara_owner())
WITH CHECK (public.is_posara_owner());

-- 2. user_plans: User hanya boleh melihat & membuat paket 'free' miliknya sendiri
DROP POLICY IF EXISTS "Allow user to read own plan" ON public.user_plans;
DROP POLICY IF EXISTS "Allow user to insert own plan" ON public.user_plans;
DROP POLICY IF EXISTS "Allow user to update own plan" ON public.user_plans;
DROP POLICY IF EXISTS "Allow public all on user_plans" ON public.user_plans;

CREATE POLICY "Allow user to read own plan"
ON public.user_plans FOR SELECT
TO authenticated
USING (auth.uid()::text = id OR public.is_posara_owner());

CREATE POLICY "Allow user to insert own free plan"
ON public.user_plans FOR INSERT
TO authenticated
WITH CHECK (
  auth.uid()::text = id
  AND plan = 'free'
  AND credits_total = 20
  AND credits_remaining <= 20
);

CREATE POLICY "Allow user to update own plan"
ON public.user_plans FOR UPDATE
TO authenticated
USING (auth.uid()::text = id OR public.is_posara_owner())
WITH CHECK (auth.uid()::text = id OR public.is_posara_owner());

-- 3. upgrade_requests: User hanya bisa lihat & buat miliknya (status wajib 'pending')
DROP POLICY IF EXISTS "Allow users to view own upgrade requests" ON public.upgrade_requests;
DROP POLICY IF EXISTS "Allow users to insert upgrade requests" ON public.upgrade_requests;
DROP POLICY IF EXISTS "Allow owner to update upgrade requests" ON public.upgrade_requests;
DROP POLICY IF EXISTS "Allow public all on upgrade_requests" ON public.upgrade_requests;

CREATE POLICY "Allow users to view own upgrade requests"
ON public.upgrade_requests FOR SELECT
TO authenticated
USING (auth.uid()::text = uid OR public.is_posara_owner());

CREATE POLICY "Allow users to insert own pending upgrade requests"
ON public.upgrade_requests FOR INSERT
TO authenticated
WITH CHECK (
  auth.uid()::text = uid
  AND status = 'pending'
);

CREATE POLICY "Allow owner only to update upgrade requests"
ON public.upgrade_requests FOR UPDATE
TO authenticated
USING (public.is_posara_owner())
WITH CHECK (public.is_posara_owner());

-- 4. visitor_feedback: Pengunjung bisa submit, hanya Owner yang bisa membaca
DROP POLICY IF EXISTS "Public can submit visitor feedback" ON public.visitor_feedback;
DROP POLICY IF EXISTS "Owner can read visitor feedback" ON public.visitor_feedback;

CREATE POLICY "Public can submit visitor feedback"
ON public.visitor_feedback FOR INSERT
TO public
WITH CHECK (true);

CREATE POLICY "Owner can read visitor feedback"
ON public.visitor_feedback FOR SELECT
TO authenticated
USING (public.is_posara_owner());

-- ==============================================================================
-- ENABLE SUPABASE REALTIME REPLICATION (Aman dijalankan ulang)
-- ==============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'user_plans'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.user_plans;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'upgrade_requests'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.upgrade_requests;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'booth_settings'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.booth_settings;
  END IF;
END $$;
