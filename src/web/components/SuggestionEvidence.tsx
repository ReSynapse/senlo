export function SuggestionEvidence({ quotes }: { quotes?: readonly string[] }) {
  if (!quotes?.length) return null;
  return (
    <details class="suggestion-evidence">
      <summary>Suggested details</summary>
      <p>Draft details came from these source phrases. Review before saving.</p>
      {quotes.map((quote) => (
        <blockquote key={quote}>“{quote}”</blockquote>
      ))}
    </details>
  );
}
