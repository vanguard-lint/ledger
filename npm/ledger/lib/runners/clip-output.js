'use strict';

/** Shortens to about `max` characters, keeping 1/4 from the start and 3/4 from the end, where build errors usually are. */
function clipHeadTail(value, max = 4096) {
  const text = String((typeof value === 'string' ? value : JSON.stringify(value)) ?? '');
  if (text.length <= max) return text;
  const head = Math.floor(max / 4);
  const tail = max - head;
  return `${text.slice(0, head)}\n… [${text.length - max} chars omitted] …\n${text.slice(-tail)}`;
}

module.exports = { clipHeadTail };
