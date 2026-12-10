import { bundledLanguages } from 'shiki';

// Shiki's CSS grammar has a hardcoded list of pseudo-classes, so newer ones
// like :heading / :heading(n) need patching in.
export async function getPatchedCSSLang() {
  const [css] = (await bundledLanguages.css()).default;
  const repo = css.repository;
  const fnPatterns = repo['functional-pseudo-classes'].patterns!;
  const nthRule = fnPatterns.find((p) => String(p.begin).includes('nth-'));
  if (!nthRule) throw Error("Couldn't find nth-child rule in CSS grammar");

  return {
    ...css,
    repository: {
      ...repo,
      'pseudo-classes': {
        ...repo['pseudo-classes'],
        match: String(repo['pseudo-classes'].match).replace(
          '(?:active|',
          '(?:active|heading(?!\\()|',
        ),
      },
      'functional-pseudo-classes': {
        patterns: [
          ...fnPatterns,
          { ...nthRule, begin: '(?i)((:)heading)(\\()' },
        ],
      },
    },
  };
}
