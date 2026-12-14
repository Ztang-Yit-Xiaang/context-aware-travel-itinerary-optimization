import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// Assistant prose can come from the language model, so a Markdown link becomes an anchor only
// when it points at one of the official hosts the app cites itself.
const source = fs.readFileSync(new URL('../../src/itinerary_system/product_app/static/js/copilot.js', import.meta.url), 'utf8');
const start = source.indexOf('  function appendMessageText(');
const end = source.indexOf('  function appendMessage(', start);

function render(text) {
  assert.ok(start >= 0 && end > start, 'Message reference renderer missing');
  const paragraph = { textContent: '', children: [], append(...items) { this.children.push(...items); } };
  const document = { createElement: tag => ({ tag, textContent: '', href: '', target: '', rel: '' }) };
  new Function('document', `${source.slice(start, end)}\nreturn appendMessageText;`)(document)(paragraph, text);
  return paragraph;
}

const anchors = paragraph => paragraph.children.filter(child => typeof child === 'object');

test('a link to an unlisted host renders as plain text with no anchor', () => {
  for (const text of [
    'See [the official page](https://evil.example/phish) now.',
    'See [NPS](https://www.nps.gov.evil.example/yose) now.',
    'See [NPS](https://evil.example/https://www.nps.gov/) now.',
    'See [NPS](http://www.nps.gov/yose/) now.',
    'See [NPS](https://www.nps.gov:8443/yose/) now.',
  ]) {
    const paragraph = render(text);
    assert.equal(anchors(paragraph).length, 0, text);
    assert.equal(paragraph.textContent, text);
  }
});

test('an official host keeps its anchor and an unlisted one beside it stays text', () => {
  const text = 'Check [Caltrans](https://roads.dot.ca.gov/roadscell.php?roadnumber=1) and [this](https://evil.example/).';
  const paragraph = render(text);
  const links = anchors(paragraph);
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'https://roads.dot.ca.gov/roadscell.php?roadnumber=1');
  assert.equal(links[0].rel, 'noopener noreferrer');
  assert.equal(paragraph.children[0], 'Check ');
  assert.equal(paragraph.children.at(-1), ' and [this](https://evil.example/).');
});
