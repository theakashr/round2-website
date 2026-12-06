-- ====================================================================
-- Migration 010: Phase 10 Private Supabase Storage Bucket for Quiz Uploads
-- Never make this bucket public because uploaded files contain answers.
-- ====================================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'quiz-uploads',
  'quiz-uploads',
  false,
  10485760,
  ARRAY[
    'text/csv',
    'text/plain',
    'application/csv',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/pdf',
    'application/octet-stream'
  ]
)
ON CONFLICT (id) DO UPDATE
SET
  public = false,
  file_size_limit = 10485760,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Restrict storage.objects in quiz-uploads strictly to service_role (backend admin API)
DROP POLICY IF EXISTS quiz_uploads_service_all ON storage.objects;
CREATE POLICY quiz_uploads_service_all ON storage.objects
  FOR ALL TO service_role
  USING (bucket_id = 'quiz-uploads')
  WITH CHECK (bucket_id = 'quiz-uploads');
