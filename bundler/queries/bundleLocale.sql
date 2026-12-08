SELECT
  clips.id,
  clips.client_id,
  path,
  original_sentence_id as sentence_id,
  REPLACE(sentence, '\r\n', ' ') AS sentence,
  -- The sentence's domains, looked up for this clip only: each once (the table holds
  -- copies of a row), by name, as in the sentence files
  COALESCE((
    SELECT GROUP_CONCAT(DISTINCT d.domain ORDER BY d.domain)
    FROM sentence_domains sd
      INNER JOIN domains d ON sd.domain_id = d.id
    WHERE sd.sentence_id = clips.original_sentence_id
  ), '') AS sentence_domain,
  clip_votes.up_votes,
  clip_votes.down_votes,
  COALESCE(age, '') AS age,
  COALESCE(gender, '') AS gender,
  -- The speaker's accents in this language, looked up for this clip only
  COALESCE((
    SELECT GROUP_CONCAT(a.accent_name ORDER BY uca.accent_id SEPARATOR '|')
    FROM user_client_accents uca
      JOIN accents a ON a.id = uca.accent_id
    WHERE uca.client_id = clips.client_id
      AND uca.locale_id = clips.locale_id
      AND a.accent_name != 'unspecified'
      AND a.accent_name != ''
  ), '') AS accents,
  COALESCE(client_variant.variant, '') AS variant,
  locales.name AS locale,
  -- The sentence's segment, looked up for this clip only: its Target Segments term, the first by
  -- name when it has several
  COALESCE((
    SELECT MIN(tt.term_name)
    FROM taxonomy_entries te
      INNER JOIN taxonomy_terms tt ON te.term_id = tt.id
      INNER JOIN taxonomies tx ON tt.taxonomy_id = tx.id
    WHERE te.sentence_id = clips.original_sentence_id
      AND tx.tax_name = 'Target Segments'
  ), '') AS segment
FROM clips
  -- The clip's votes up to the cut-off, each counted once
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(v.is_valid), 0) AS up_votes,
      COALESCE(SUM(NOT v.is_valid), 0) AS down_votes
    FROM votes v
    WHERE v.clip_id = clips.id
      AND v.created_at <= ?
  ) clip_votes ON TRUE
  LEFT JOIN locales ON clips.locale_id = locales.id
  -- Get users variant for clips locale
  LEFT JOIN (
    SELECT ucv.client_id,
      ucv.locale_id,
      v.variant_name as variant
    FROM user_client_variants ucv
      JOIN variants v ON v.id = ucv.variant_id
  ) client_variant ON clips.client_id = client_variant.client_id AND clips.locale_id = client_variant.locale_id
  -- A subquery for demographics is faster than a full join
  LEFT JOIN (
    SELECT clip_demographics.clip_id,
      ages.age,
      genders.gender
    FROM clip_demographics
      LEFT JOIN demographics ON clip_demographics.demographic_id = demographics.id
      LEFT JOIN ages ON demographics.age_id = ages.id
      LEFT JOIN genders ON demographics.gender_id = genders.id
  ) demographics ON clips.id = demographics.clip_id
-- The clips of the window and their votes up to the cut-off. Accents, variants, demographics,
-- sentence domains and segments carry no time: they are read as they are when the query runs.
WHERE clips.created_at BETWEEN ? AND ?
AND locales.name = ?
AND (
  -- For unlicensed (NULL): exclude sentences with any license
  (? IS NULL AND NOT EXISTS (
    SELECT 1 FROM taxonomy_entries te
    INNER JOIN taxonomy_terms tt ON te.term_id = tt.id
    WHERE te.sentence_id = clips.original_sentence_id
      AND tt.taxonomy_id = (SELECT id FROM taxonomies WHERE tax_name = 'Licence')
  ))
  OR
  -- For a specific license: only include sentences with that exact license
  (? IS NOT NULL AND EXISTS (
    SELECT 1 FROM taxonomy_entries te
    INNER JOIN taxonomy_terms tt ON te.term_id = tt.id
    WHERE te.sentence_id = clips.original_sentence_id
      AND tt.taxonomy_id = (SELECT id FROM taxonomies WHERE tax_name = 'Licence')
      AND tt.term_name = ?
  ))
)
GROUP BY clips.id
