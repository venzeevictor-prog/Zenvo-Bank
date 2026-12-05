-- Optional customer profile pictures, uploaded by authorized staff.
ALTER TABLE user_profiles
  ADD COLUMN profile_photo_data bytea,
  ADD COLUMN profile_photo_mime text,
  ADD COLUMN profile_photo_updated_at timestamptz,
  ADD CONSTRAINT user_profiles_profile_photo_check CHECK (
    (profile_photo_data IS NULL AND profile_photo_mime IS NULL AND profile_photo_updated_at IS NULL)
    OR
    (profile_photo_data IS NOT NULL AND profile_photo_mime IS NOT NULL AND profile_photo_mime IN ('image/jpeg','image/png','image/webp')
      AND profile_photo_updated_at IS NOT NULL AND octet_length(profile_photo_data) BETWEEN 1 AND 3145728)
  );
