// Renders a VERA reply. VERA answers with a small Markdown subset (bold, code,
// bulleted and numbered lists, pipe tables). Everything is built as React elements,
// never innerHTML, so model or data text can't inject markup.

const renderInline = (text, keyPrefix) => String(text)
  .split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  .filter(Boolean)
  .map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={key}>{part.slice(2, -2)}</strong>;
    if (/^`[^`]+`$/.test(part)) return <code key={key} className="vera-code">{part.slice(1, -1)}</code>;
    return <span key={key}>{part.replace(/\*([^*]+)\*/g, '$1')}</span>;
  });

const splitRow = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
const isSeparator = (line) => /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(line.trim());
const BULLET_RE = /^\s*[-*•]\s+/;
const NUMBER_RE = /^\s*\d+[.)]\s+/;

const parseBlocks = (content) => {
  const lines = String(content || '').replace(/\r/g, '').split('\n');
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim().startsWith('|')) {
      const rows = [];
      while (index < lines.length && lines[index].trim().startsWith('|')) {
        if (!isSeparator(lines[index])) rows.push(splitRow(lines[index]));
        index += 1;
      }
      if (rows.length) blocks.push({ type: 'table', head: rows[0], body: rows.slice(1) });
      continue;
    }
    const marker = BULLET_RE.test(line) ? BULLET_RE : NUMBER_RE.test(line) ? NUMBER_RE : null;
    if (marker) {
      const items = [];
      while (index < lines.length && marker.test(lines[index])) {
        items.push(lines[index].replace(marker, ''));
        index += 1;
      }
      blocks.push({ type: marker === NUMBER_RE ? 'ol' : 'ul', items });
      continue;
    }
    if (line.trim()) blocks.push({ type: 'p', text: line.replace(/^#{1,6}\s+/, '') });
    index += 1;
  }
  return blocks;
};

export default function VeraMessage({ content }) {
  return (
    <div className="vera-answer">
      {parseBlocks(content).map((block, i) => {
        if (block.type === 'table') {
          return (
            <div className="vera-table-wrap" key={i}>
              <table className="vera-table">
                <thead><tr>{block.head.map((cell, c) => <th key={c}>{renderInline(cell, `h${i}-${c}`)}</th>)}</tr></thead>
                <tbody>
                  {block.body.map((row, r) => (
                    <tr key={r}>{row.map((cell, c) => <td key={c}>{renderInline(cell, `c${i}-${r}-${c}`)}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.type === 'ul' || block.type === 'ol') {
          const List = block.type;
          return <List key={i} className="vera-answer__list">{block.items.map((item, k) => <li key={k}>{renderInline(item, `l${i}-${k}`)}</li>)}</List>;
        }
        return <p key={i} className="vera-answer__p">{renderInline(block.text, `p${i}`)}</p>;
      })}
    </div>
  );
}
