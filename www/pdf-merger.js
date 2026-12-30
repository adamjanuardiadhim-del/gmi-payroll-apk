/* ==========================================================================
   SimplePdfMerger — 100% Offline, Zero-Dependency Pure-JS PDF Merger
   Directly appends all original pages of any imported PDF (PDF 1.0–1.7):
   - Classic xref tables & incremental updates (/Prev)
   - Modern PDF 1.5–1.7 Cross-Reference Streams (/Type /XRef) + PNG Predictors
   - Compressed Object Streams (/Type /ObjStm, FlateDecode via native DecompressionStream)
   - Handles array /DecodeParms, indirect /Kids, %PDF- prefix offsets, and broken-xref fallback
   ========================================================================== */

(function (global) {
  'use strict';

  function bytesToLatin1(u8, start = 0, end = u8.length) {
    let out = '';
    const chunk = 0x8000;
    for (let i = start; i < end; i += chunk) {
      const slice = u8.subarray(i, Math.min(i + chunk, end));
      out += String.fromCharCode.apply(null, slice);
    }
    return out;
  }

  function latin1ToBytes(str) {
    const u8 = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      u8[i] = str.charCodeAt(i) & 0xff;
    }
    return u8;
  }

  function concatBytes(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  }

  function findBytes(haystack, needleStr, fromIndex = 0) {
    const needle = latin1ToBytes(needleStr);
    const limit = haystack.length - needle.length;
    outer: for (let i = fromIndex; i <= limit; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  function findLastBytes(haystack, needleStr, fromIndex = haystack.length - 1) {
    const needle = latin1ToBytes(needleStr);
    const start = Math.min(fromIndex, haystack.length - needle.length);
    outer: for (let i = start; i >= 0; i--) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  // Deadlock-free native browser FlateDecode decompression (handles streams of any size)
  async function inflateZlib(compressedBytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Browser tidak mendukung DecompressionStream untuk PDF terkompresi.');
    }
    let end = compressedBytes.length;
    while (end > 0 && (compressedBytes[end - 1] === 0x0a || compressedBytes[end - 1] === 0x0d)) {
      end--;
    }
    const trimmed = compressedBytes.subarray(0, end);

    const tryFormat = async (fmt) => {
      const stream = new Blob([trimmed]).stream().pipeThrough(new DecompressionStream(fmt));
      const buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    };

    try {
      return await tryFormat('deflate');
    } catch (_) {
      return await tryFormat('deflate-raw');
    }
  }

  // Decode PNG predictor (10–15) used by PDF 1.5+ /XRef streams (Excel, Chrome, Word, Acrobat)
  function decodePngPredictor(data, columns) {
    const rowSize = columns + 1;
    const rows = Math.floor(data.length / rowSize);
    const out = new Uint8Array(rows * columns);

    const paeth = (a, b, c) => {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      if (pa <= pb && pa <= pc) return a;
      if (pb <= pc) return b;
      return c;
    };

    for (let r = 0; r < rows; r++) {
      const filter = data[r * rowSize];
      const inOff = r * rowSize + 1;
      const outOff = r * columns;
      for (let c = 0; c < columns; c++) {
        const raw = data[inOff + c];
        const left = c > 0 ? out[outOff + c - 1] : 0;
        const up = r > 0 ? out[outOff - columns + c] : 0;
        const upLeft = r > 0 && c > 0 ? out[outOff - columns + c - 1] : 0;

        let val = raw;
        if (filter === 1) val = (raw + left) & 0xff;
        else if (filter === 2) val = (raw + up) & 0xff;
        else if (filter === 3) val = (raw + ((left + up) >> 1)) & 0xff;
        else if (filter === 4) val = (raw + paeth(left, up, upLeft)) & 0xff;
        out[outOff + c] = val;
      }
    }
    return out;
  }

  function readUintBE(bytes, offset, length) {
    let val = 0;
    for (let i = 0; i < length; i++) {
      val = val * 256 + (bytes[offset + i] || 0);
    }
    return val;
  }

  function extractDict(str, startIdx) {
    let depth = 0;
    let inParen = 0;
    let i = startIdx;
    const len = str.length;
    while (i < len) {
      const ch = str[i];
      if (inParen > 0) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '(') inParen++;
        else if (ch === ')') inParen--;
        i++;
        continue;
      }
      if (ch === '(') {
        inParen = 1;
        i++;
        continue;
      }
      if (ch === '<' && str[i + 1] === '<') {
        depth++;
        i += 2;
        continue;
      }
      if (ch === '>' && str[i + 1] === '>') {
        depth--;
        i += 2;
        if (depth === 0) return { dict: str.slice(startIdx, i), endIdx: i };
        continue;
      }
      i++;
    }
    return null;
  }

  function getDictEntry(dictStr, keyName) {
    if (!dictStr || !dictStr.startsWith('<<')) return null;
    const inner = dictStr.slice(2, -2);
    let i = 0;
    const len = inner.length;
    const isWs = c => c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\0';
    const isDelim = c => isWs(c) || c === '/' || c === '<' || c === '>' || c === '[' || c === ']' || c === '(' || c === ')' || c === '%';

    const skipWsAndComments = () => {
      while (i < len) {
        if (isWs(inner[i])) { i++; continue; }
        if (inner[i] === '%') {
          while (i < len && inner[i] !== '\n' && inner[i] !== '\r') i++;
          continue;
        }
        break;
      }
    };

    const readValue = () => {
      skipWsAndComments();
      const start = i;
      if (i >= len) return '';
      const ch = inner[i];
      if (ch === '<' && inner[i + 1] === '<') {
        const res = extractDict(inner, i);
        if (res) { i = res.endIdx; return res.dict; }
      }
      if (ch === '<') {
        const end = inner.indexOf('>', i + 1);
        i = end >= 0 ? end + 1 : len;
        return inner.slice(start, i);
      }
      if (ch === '[') {
        let d = 0, p = 0;
        while (i < len) {
          const c = inner[i];
          if (p > 0) {
            if (c === '\\') { i += 2; continue; }
            if (c === '(') p++;
            else if (c === ')') p--;
            i++;
            continue;
          }
          if (c === '(') { p = 1; i++; continue; }
          if (c === '[') d++;
          else if (c === ']') { d--; i++; if (d === 0) break; continue; }
          i++;
        }
        return inner.slice(start, i);
      }
      if (ch === '(') {
        let p = 0;
        while (i < len) {
          const c = inner[i];
          if (c === '\\') { i += 2; continue; }
          if (c === '(') p++;
          else if (c === ')') { p--; i++; if (p === 0) break; continue; }
          i++;
        }
        return inner.slice(start, i);
      }
      if (ch === '/') {
        i++;
        while (i < len && !isDelim(inner[i])) i++;
        return inner.slice(start, i);
      }
      while (i < len && !isDelim(inner[i])) i++;
      const tok1 = inner.slice(start, i);
      if (/^\d+$/.test(tok1)) {
        const saved = i;
        skipWsAndComments();
        const s2 = i;
        while (i < len && !isDelim(inner[i])) i++;
        const tok2 = inner.slice(s2, i);
        if (/^\d+$/.test(tok2)) {
          skipWsAndComments();
          if (inner[i] === 'R' && (i + 1 >= len || isDelim(inner[i + 1]))) {
            i++;
            return `${tok1} ${tok2} R`;
          }
        }
        i = saved;
      }
      return tok1;
    };

    while (i < len) {
      skipWsAndComments();
      if (i >= len) break;
      if (inner[i] !== '/') {
        readValue();
        continue;
      }
      const kStart = i;
      i++;
      while (i < len && !isDelim(inner[i])) i++;
      const key = inner.slice(kStart, i);
      const val = readValue();
      if (key === keyName) return val.trim();
    }
    return null;
  }

  function setDictEntry(dictStr, keyName, newValueStr) {
    if (!dictStr || !dictStr.startsWith('<<')) return dictStr;
    const inner = dictStr.slice(2, -2);
    let i = 0;
    const len = inner.length;
    const isWs = c => c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\0';
    const isDelim = c => isWs(c) || c === '/' || c === '<' || c === '>' || c === '[' || c === ']' || c === '(' || c === ')' || c === '%';

    const skipWsAndComments = () => {
      while (i < len) {
        if (isWs(inner[i])) { i++; continue; }
        if (inner[i] === '%') {
          while (i < len && inner[i] !== '\n' && inner[i] !== '\r') i++;
          continue;
        }
        break;
      }
    };

    const readValueRange = () => {
      skipWsAndComments();
      const start = i;
      if (i >= len) return [start, start];
      const ch = inner[i];
      if (ch === '<' && inner[i + 1] === '<') {
        const res = extractDict(inner, i);
        if (res) { i = res.endIdx; return [start, i]; }
      }
      if (ch === '<') {
        const end = inner.indexOf('>', i + 1);
        i = end >= 0 ? end + 1 : len;
        return [start, i];
      }
      if (ch === '[') {
        let d = 0, p = 0;
        while (i < len) {
          const c = inner[i];
          if (p > 0) {
            if (c === '\\') { i += 2; continue; }
            if (c === '(') p++;
            else if (c === ')') p--;
            i++;
            continue;
          }
          if (c === '(') { p = 1; i++; continue; }
          if (c === '[') d++;
          else if (c === ']') { d--; i++; if (d === 0) break; continue; }
          i++;
        }
        return [start, i];
      }
      if (ch === '(') {
        let p = 0;
        while (i < len) {
          const c = inner[i];
          if (c === '\\') { i += 2; continue; }
          if (c === '(') p++;
          else if (c === ')') { p--; i++; if (p === 0) break; continue; }
          i++;
        }
        return [start, i];
      }
      if (ch === '/') {
        i++;
        while (i < len && !isDelim(inner[i])) i++;
        return [start, i];
      }
      while (i < len && !isDelim(inner[i])) i++;
      const tok1 = inner.slice(start, i);
      if (/^\d+$/.test(tok1)) {
        const saved = i;
        skipWsAndComments();
        const s2 = i;
        while (i < len && !isDelim(inner[i])) i++;
        const tok2 = inner.slice(s2, i);
        if (/^\d+$/.test(tok2)) {
          skipWsAndComments();
          if (inner[i] === 'R' && (i + 1 >= len || isDelim(inner[i + 1]))) {
            i++;
            return [start, i];
          }
        }
        i = saved;
      }
      return [start, i];
    };

    while (i < len) {
      skipWsAndComments();
      if (i >= len) break;
      if (inner[i] !== '/') {
        readValueRange();
        continue;
      }
      const kStart = i;
      i++;
      while (i < len && !isDelim(inner[i])) i++;
      const key = inner.slice(kStart, i);
      const [vStart, vEnd] = readValueRange();
      if (key === keyName) {
        return `<<${inner.slice(0, vStart)}${newValueStr}${inner.slice(vEnd)}>>`;
      }
    }
    return `<<${inner} ${keyName} ${newValueStr}>>`;
  }

  function renumberRefs(syntaxStr, idOffset) {
    if (!idOffset) return syntaxStr;
    let out = '';
    let i = 0;
    const len = syntaxStr.length;
    const isWs = c => c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\0';
    const isDelim = c => !c || isWs(c) || c === '/' || c === '<' || c === '>' || c === '[' || c === ']' || c === '(' || c === ')' || c === '%';

    while (i < len) {
      const ch = syntaxStr[i];
      if (ch === '(') {
        const start = i;
        let depth = 0;
        while (i < len) {
          if (syntaxStr[i] === '\\') { i += 2; continue; }
          if (syntaxStr[i] === '(') depth++;
          else if (syntaxStr[i] === ')') { depth--; i++; if (depth === 0) break; continue; }
          i++;
        }
        out += syntaxStr.slice(start, i);
        continue;
      }
      if (ch === '<' && syntaxStr[i + 1] === '<') {
        out += '<<';
        i += 2;
        continue;
      }
      if (ch === '<') {
        const end = syntaxStr.indexOf('>', i + 1);
        const stop = end >= 0 ? end + 1 : len;
        out += syntaxStr.slice(i, stop);
        i = stop;
        continue;
      }
      if (ch === '%') {
        let stop = i;
        while (stop < len && syntaxStr[stop] !== '\n' && syntaxStr[stop] !== '\r') stop++;
        out += syntaxStr.slice(i, stop);
        i = stop;
        continue;
      }
      if (ch >= '0' && ch <= '9' && (i === 0 || isDelim(syntaxStr[i - 1]))) {
        const rest = syntaxStr.slice(i, i + 32);
        const m = /^(\d+)([ \t\r\n]+)(\d+)([ \t\r\n]+)R(?=$|[ \t\r\n\f\0\/<>\[\]()%])/.exec(rest);
        if (m) {
          const oldId = parseInt(m[1], 10);
          out += `${oldId + idOffset} 0 R`;
          i += m[0].length;
          continue;
        }
      }
      out += ch;
      i++;
    }
    return out;
  }

  function readObjectAtOffset(pdfBytes, offset) {
    const headerSlice = bytesToLatin1(pdfBytes, offset, Math.min(pdfBytes.length, offset + 64));
    const hm = /^\s*(\d+)\s+(\d+)\s+obj\b/.exec(headerSlice);
    if (!hm) return null;
    const id = parseInt(hm[1], 10);
    let pos = offset + hm[0].length;

    while (pos < pdfBytes.length && (pdfBytes[pos] === 0x20 || pdfBytes[pos] === 0x09 || pdfBytes[pos] === 0x0a || pdfBytes[pos] === 0x0d)) {
      pos++;
    }

    if (pdfBytes[pos] === 0x3c && pdfBytes[pos + 1] === 0x3c) {
      let dictRes = null;
      let windowLen = 65536;
      while (!dictRes && pos + windowLen <= pdfBytes.length + 65536) {
        const chunkStr = bytesToLatin1(pdfBytes, pos, Math.min(pdfBytes.length, pos + windowLen));
        dictRes = extractDict(chunkStr, 0);
        if (dictRes) break;
        if (pos + windowLen >= pdfBytes.length) break;
        windowLen *= 2;
      }

      if (dictRes) {
        const afterDict = pos + dictRes.endIdx;
        let sPos = afterDict;
        while (sPos < pdfBytes.length && (pdfBytes[sPos] === 0x20 || pdfBytes[sPos] === 0x09 || pdfBytes[sPos] === 0x0a || pdfBytes[sPos] === 0x0d)) {
          sPos++;
        }
        const maybeStream = bytesToLatin1(pdfBytes, sPos, Math.min(pdfBytes.length, sPos + 6));
        if (maybeStream === 'stream') {
          let streamStart = sPos + 6;
          if (pdfBytes[streamStart] === 0x0d && pdfBytes[streamStart + 1] === 0x0a) streamStart += 2;
          else if (pdfBytes[streamStart] === 0x0a || pdfBytes[streamStart] === 0x0d) streamStart += 1;

          const lenVal = getDictEntry(dictRes.dict, '/Length');
          let streamEnd = -1;
          if (lenVal && /^\d+$/.test(lenVal)) {
            const declaredLen = parseInt(lenVal, 10);
            const candidateEnd = streamStart + declaredLen;
            if (candidateEnd <= pdfBytes.length) {
              const checkSlice = bytesToLatin1(pdfBytes, candidateEnd, Math.min(pdfBytes.length, candidateEnd + 20));
              if (/^\s*endstream/.test(checkSlice)) {
                streamEnd = candidateEnd;
              }
            }
          }
          if (streamEnd < 0) {
            streamEnd = findBytes(pdfBytes, 'endstream', streamStart);
            if (streamEnd < 0) return null;
            if (streamEnd > streamStart && pdfBytes[streamEnd - 1] === 0x0a) {
              streamEnd--;
              if (streamEnd > streamStart && pdfBytes[streamEnd - 1] === 0x0d) streamEnd--;
            } else if (streamEnd > streamStart && pdfBytes[streamEnd - 1] === 0x0d) {
              streamEnd--;
            }
          }
          return {
            id,
            bodyStr: dictRes.dict,
            streamBytes: pdfBytes.subarray(streamStart, streamEnd)
          };
        }
        return { id, bodyStr: dictRes.dict, streamBytes: null };
      }
    }

    const endIdx = findBytes(pdfBytes, 'endobj', pos);
    if (endIdx < 0) return null;
    const bodyStr = bytesToLatin1(pdfBytes, pos, endIdx).trim();
    return { id, bodyStr, streamBytes: null };
  }

  // Fallback scanner for PDFs with non-standard or missing xref entries
  function scanAllObjectsFallback(pdfBytes, objects) {
    const fullStr = bytesToLatin1(pdfBytes);
    const re = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    while ((m = re.exec(fullStr)) !== null) {
      const startOff = m.index + (m[0][0] === '\r' || m[0][0] === '\n' ? 1 : 0);
      const obj = readObjectAtOffset(pdfBytes, startOff);
      if (obj) {
        objects.set(obj.id, { bodyStr: obj.bodyStr, streamBytes: obj.streamBytes });
      }
    }
  }

  async function parsePdf(rawBytesInput) {
    // Strip any leading garbage before %PDF-
    let pdfBytes = rawBytesInput instanceof Uint8Array ? rawBytesInput : new Uint8Array(rawBytesInput);
    const hdrOff = findBytes(pdfBytes, '%PDF-', 0);
    if (hdrOff > 0) pdfBytes = pdfBytes.subarray(hdrOff);

    const objects = new Map();
    const xrefTable = new Map();
    let rootId = null;

    const startXrefPos = findLastBytes(pdfBytes, 'startxref');
    const visitedXrefs = new Set();

    const parseXrefAt = async (xrefOffset) => {
      if (visitedXrefs.has(xrefOffset) || xrefOffset < 0 || xrefOffset >= pdfBytes.length) return;
      visitedXrefs.add(xrefOffset);

      const head = bytesToLatin1(pdfBytes, xrefOffset, Math.min(pdfBytes.length, xrefOffset + 32));
      if (/^\s*xref\b/.test(head)) {
        const trailerPos = findBytes(pdfBytes, 'trailer', xrefOffset);
        if (trailerPos < 0) return;
        const xrefText = bytesToLatin1(pdfBytes, xrefOffset, trailerPos);
        const lines = xrefText.split(/\r\n|\n|\r/);
        let curId = 0;
        let remaining = 0;
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line === 'xref') continue;
          if (remaining === 0) {
            const sm = /^(\d+)\s+(\d+)$/.exec(line);
            if (sm) {
              curId = parseInt(sm[1], 10);
              remaining = parseInt(sm[2], 10);
            }
          } else {
            const em = /^(\d{10})\s+(\d{5})\s+([nf])/.exec(line);
            if (em) {
              if (!xrefTable.has(curId)) {
                if (em[3] === 'n') {
                  xrefTable.set(curId, { type: 1, field2: parseInt(em[1], 10), field3: parseInt(em[2], 10) });
                } else {
                  xrefTable.set(curId, { type: 0, field2: 0, field3: 0 });
                }
              }
              curId++;
              remaining--;
            }
          }
        }

        const trailerChunk = bytesToLatin1(pdfBytes, trailerPos, Math.min(pdfBytes.length, trailerPos + 8192));
        const dictStart = trailerChunk.indexOf('<<');
        if (dictStart >= 0) {
          const tRes = extractDict(trailerChunk, dictStart);
          if (tRes) {
            if (!rootId) {
              const rRef = getDictEntry(tRes.dict, '/Root');
              const rm = /^(\d+)\s+\d+\s+R$/.exec(rRef || '');
              if (rm) rootId = parseInt(rm[1], 10);
            }
            const xrefStm = getDictEntry(tRes.dict, '/XRefStm');
            if (xrefStm && /^\d+$/.test(xrefStm)) {
              await parseXrefAt(parseInt(xrefStm, 10));
            }
            const prev = getDictEntry(tRes.dict, '/Prev');
            if (prev && /^\d+$/.test(prev)) {
              await parseXrefAt(parseInt(prev, 10));
            }
          }
        }
      } else {
        // PDF 1.5+ Cross-Reference Stream (/Type /XRef)
        const xrefObj = readObjectAtOffset(pdfBytes, xrefOffset);
        if (!xrefObj || !xrefObj.streamBytes) return;

        if (!rootId) {
          const rRef = getDictEntry(xrefObj.bodyStr, '/Root');
          const rm = /^(\d+)\s+\d+\s+R$/.exec(rRef || '');
          if (rm) rootId = parseInt(rm[1], 10);
        }

        let streamData = xrefObj.streamBytes;
        const filter = getDictEntry(xrefObj.bodyStr, '/Filter') || '';
        if (filter.includes('/FlateDecode')) {
          streamData = await inflateZlib(streamData);
        }

        const wStr = getDictEntry(xrefObj.bodyStr, '/W') || '[1 2 1]';
        const wNums = (wStr.match(/\d+/g) || []).map(Number);
        const w1 = wNums[0] || 0;
        const w2 = wNums[1] || 0;
        const w3 = wNums[2] || 0;
        const entrySize = w1 + w2 + w3;

        // Handle both dict `<< ... >>` and array `[ << ... >> ]` /DecodeParms!
        const decodeParmsRaw = getDictEntry(xrefObj.bodyStr, '/DecodeParms');
        if (decodeParmsRaw) {
          const dpStart = decodeParmsRaw.indexOf('<<');
          if (dpStart >= 0) {
            const dpRes = extractDict(decodeParmsRaw, dpStart);
            if (dpRes) {
              const pred = parseInt(getDictEntry(dpRes.dict, '/Predictor') || '1', 10);
              const cols = parseInt(getDictEntry(dpRes.dict, '/Columns') || String(entrySize || 1), 10);
              if (pred >= 10 && cols > 0) {
                streamData = decodePngPredictor(streamData, cols);
              }
            }
          }
        }

        const sizeVal = parseInt(getDictEntry(xrefObj.bodyStr, '/Size') || '0', 10);
        const indexStr = getDictEntry(xrefObj.bodyStr, '/Index');
        const indexNums = indexStr ? (indexStr.match(/\d+/g) || []).map(Number) : [0, sizeVal];

        let ptr = 0;
        for (let k = 0; k < indexNums.length; k += 2) {
          const firstObj = indexNums[k];
          const count = indexNums[k + 1] || 0;
          for (let j = 0; j < count; j++) {
            if (ptr + entrySize > streamData.length) break;
            const type = w1 === 0 ? 1 : readUintBE(streamData, ptr, w1);
            const f2 = w2 === 0 ? 0 : readUintBE(streamData, ptr + w1, w2);
            const f3 = w3 === 0 ? 0 : readUintBE(streamData, ptr + w1 + w2, w3);
            ptr += entrySize;
            const objId = firstObj + j;
            if (!xrefTable.has(objId)) {
              if (type === 1 || type === 2) {
                xrefTable.set(objId, { type, field2: f2, field3: f3 });
              } else {
                xrefTable.set(objId, { type: 0, field2: 0, field3: 0 });
              }
            }
          }
        }

        const prev = getDictEntry(xrefObj.bodyStr, '/Prev');
        if (prev && /^\d+$/.test(prev)) {
          await parseXrefAt(parseInt(prev, 10));
        }
      }
    };

    if (startXrefPos >= 0) {
      const tailStr = bytesToLatin1(pdfBytes, startXrefPos, Math.min(pdfBytes.length, startXrefPos + 128));
      const sxm = /startxref\s+(\d+)/.exec(tailStr);
      if (sxm) {
        await parseXrefAt(parseInt(sxm[1], 10));
      }
    }

    const objStmIds = new Set();
    for (const [id, entry] of xrefTable.entries()) {
      if (entry.type === 1) {
        const obj = readObjectAtOffset(pdfBytes, entry.field2);
        if (obj) {
          objects.set(id, { bodyStr: obj.bodyStr, streamBytes: obj.streamBytes });
        }
      } else if (entry.type === 2) {
        objStmIds.add(entry.field2);
      }
    }

    // Fallback scan if xref table was empty or incomplete
    if (objects.size === 0) {
      scanAllObjectsFallback(pdfBytes, objects);
    }

    // Also detect any /ObjStm objects that may have been missed
    for (const [id, obj] of objects.entries()) {
      if (obj.streamBytes && getDictEntry(obj.bodyStr, '/Type') === '/ObjStm') {
        objStmIds.add(id);
      }
    }

    // Unpack all compressed /ObjStm streams
    for (const stmId of objStmIds) {
      const stmObj = objects.get(stmId);
      if (!stmObj || !stmObj.streamBytes) continue;

      let raw = stmObj.streamBytes;
      const filter = getDictEntry(stmObj.bodyStr, '/Filter') || '';
      if (filter.includes('/FlateDecode')) {
        raw = await inflateZlib(raw);
      }
      const nCount = parseInt(getDictEntry(stmObj.bodyStr, '/N') || '0', 10);
      const firstOff = parseInt(getDictEntry(stmObj.bodyStr, '/First') || '0', 10);
      if (nCount <= 0 || firstOff <= 0) continue;

      const headerNums = (bytesToLatin1(raw, 0, firstOff).match(/\d+/g) || []).map(Number);
      const pairs = [];
      for (let i = 0; i < nCount * 2 && i + 1 < headerNums.length; i += 2) {
        pairs.push({ id: headerNums[i], relOff: headerNums[i + 1] });
      }
      for (let i = 0; i < pairs.length; i++) {
        const start = firstOff + pairs[i].relOff;
        const end = i + 1 < pairs.length ? firstOff + pairs[i + 1].relOff : raw.length;
        const bodyStr = bytesToLatin1(raw, start, end).trim();
        const xEntry = xrefTable.get(pairs[i].id);
        const isAuthoritative = !xEntry || (xEntry.type === 2 && xEntry.field2 === stmId);
        if (isAuthoritative && !objects.has(pairs[i].id)) {
          objects.set(pairs[i].id, { bodyStr, streamBytes: null });
        }
      }
      objects.delete(stmId);
    }

    // Remove /XRef stream objects
    for (const [id, obj] of Array.from(objects.entries())) {
      if (obj.bodyStr && getDictEntry(obj.bodyStr, '/Type') === '/XRef') {
        objects.delete(id);
      }
    }

    // Locate /Catalog if rootId wasn't found via trailer
    if (!rootId || !objects.has(rootId)) {
      for (const [id, obj] of objects.entries()) {
        if (obj.bodyStr && getDictEntry(obj.bodyStr, '/Type') === '/Catalog') {
          rootId = id;
          break;
        }
      }
    }

    if (!rootId || !objects.has(rootId)) {
      throw new Error('Catalog /Root tidak ditemukan pada file PDF.');
    }
    return { objects, rootId };
  }

  function collectPages(objects, nodeId, inherited, outPages) {
    const obj = objects.get(nodeId);
    if (!obj || !obj.bodyStr) return;
    const type = getDictEntry(obj.bodyStr, '/Type');

    const nextInherited = { ...inherited };
    for (const prop of ['/Resources', '/MediaBox', '/CropBox', '/Rotate']) {
      const val = getDictEntry(obj.bodyStr, prop);
      if (val) nextInherited[prop] = val;
    }

    if (type === '/Page') {
      let dict = obj.bodyStr;
      for (const prop of ['/Resources', '/MediaBox', '/CropBox', '/Rotate']) {
        if (!getDictEntry(dict, prop) && nextInherited[prop]) {
          dict = setDictEntry(dict, prop, nextInherited[prop]);
        }
      }
      obj.bodyStr = dict;
      outPages.push(nodeId);
      return;
    }

    if (type === '/Pages') {
      let kidsVal = getDictEntry(obj.bodyStr, '/Kids');
      if (!kidsVal) return;
      // Dereference indirect /Kids array (e.g. `/Kids 15 0 R`)
      const indirectM = /^(\d+)\s+\d+\s+R$/.exec(kidsVal);
      if (indirectM) {
        const kObj = objects.get(parseInt(indirectM[1], 10));
        kidsVal = kObj ? kObj.bodyStr : '';
      }
      const refs = kidsVal.match(/(\d+)\s+\d+\s+R/g) || [];
      for (const ref of refs) {
        const kidId = parseInt(ref, 10);
        collectPages(objects, kidId, nextInherited, outPages);
      }
    }
  }

  async function merge(pdfByteArrays) {
    if (!Array.isArray(pdfByteArrays) || pdfByteArrays.length === 0) {
      throw new Error('Tidak ada file PDF untuk digabungkan.');
    }

    const unifiedCatalogId = 1;
    const unifiedPagesId = 2;
    let nextIdOffset = 2;

    const mergedObjects = new Map();
    const allNewPageIds = [];

    for (const rawInput of pdfByteArrays) {
      const parsed = await parsePdf(rawInput);
      const catalog = parsed.objects.get(parsed.rootId);
      if (!catalog) throw new Error('Objek /Catalog tidak ditemukan.');

      const pagesRef = getDictEntry(catalog.bodyStr, '/Pages');
      const pm = /^(\d+)\s+\d+\s+R$/.exec(pagesRef || '');
      if (!pm) throw new Error('Referensi /Pages tidak ditemukan.');
      const rootPagesId = parseInt(pm[1], 10);

      const pageIds = [];
      collectPages(parsed.objects, rootPagesId, {}, pageIds);

      let maxId = 0;
      for (const id of parsed.objects.keys()) {
        if (id > maxId) maxId = id;
      }

      const offset = nextIdOffset;
      nextIdOffset += maxId;

      const pageIdSet = new Set(pageIds);

      for (const [oldId, obj] of parsed.objects.entries()) {
        if (oldId === parsed.rootId) continue;

        const newId = oldId + offset;
        let newBody = renumberRefs(obj.bodyStr, offset);

        if (pageIdSet.has(oldId)) {
          newBody = setDictEntry(newBody, '/Parent', `${unifiedPagesId} 0 R`);
        }

        if (obj.streamBytes) {
          newBody = setDictEntry(newBody, '/Length', String(obj.streamBytes.length));
        }

        mergedObjects.set(newId, { bodyStr: newBody, streamBytes: obj.streamBytes });
      }

      for (const oldPageId of pageIds) {
        allNewPageIds.push(oldPageId + offset);
      }
    }

    mergedObjects.set(unifiedCatalogId, {
      bodyStr: `<< /Type /Catalog /Pages ${unifiedPagesId} 0 R >>`,
      streamBytes: null
    });
    mergedObjects.set(unifiedPagesId, {
      bodyStr: `<< /Type /Pages /Kids [${allNewPageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${allNewPageIds.length} >>`,
      streamBytes: null
    });

    const sortedIds = Array.from(mergedObjects.keys()).sort((a, b) => a - b);
    const maxObjId = sortedIds[sortedIds.length - 1] || 2;
    const offsets = new Array(maxObjId + 1).fill(0);

    const chunks = [];
    let byteCursor = 0;
    const pushBytes = (u8) => {
      chunks.push(u8);
      byteCursor += u8.length;
    };
    const pushStr = (s) => pushBytes(latin1ToBytes(s));

    pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

    for (const id of sortedIds) {
      const obj = mergedObjects.get(id);
      offsets[id] = byteCursor;
      if (obj.streamBytes) {
        pushStr(`${id} 0 obj\n${obj.bodyStr}\nstream\n`);
        pushBytes(obj.streamBytes);
        pushStr('\nendstream\nendobj\n');
      } else {
        pushStr(`${id} 0 obj\n${obj.bodyStr}\nendobj\n`);
      }
    }

    const xrefStart = byteCursor;
    pushStr(`xref\n0 ${maxObjId + 1}\n`);
    pushStr('0000000000 65535 f \n');
    for (let id = 1; id <= maxObjId; id++) {
      if (mergedObjects.has(id)) {
        const offStr = String(offsets[id]).padStart(10, '0');
        pushStr(`${offStr} 00000 n \n`);
      } else {
        pushStr('0000000000 65535 f \n');
      }
    }

    pushStr(
      `trailer\n<< /Size ${maxObjId + 1} /Root ${unifiedCatalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
    );

    return {
      bytes: concatBytes(chunks),
      pageCount: allNewPageIds.length
    };
  }

  async function countPages(pdfBytes) {
    try {
      const parsed = await parsePdf(pdfBytes);
      const catalog = parsed.objects.get(parsed.rootId);
      const pagesRef = getDictEntry(catalog?.bodyStr || '', '/Pages');
      const pm = /^(\d+)\s+\d+\s+R$/.exec(pagesRef || '');
      if (!pm) return 1;
      const pageIds = [];
      collectPages(parsed.objects, parseInt(pm[1], 10), {}, pageIds);
      return Math.max(1, pageIds.length);
    } catch (_) {
      return 1;
    }
  }

  global.SimplePdfMerger = { merge, countPages };
})(window);
