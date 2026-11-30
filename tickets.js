// Ticket PDF and ticket web page.
const PDFDocument = require('pdfkit');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function ticketPdf(order) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 36 }), chunks = [];
    doc.on('data', c => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
    order.tickets.forEach((t, i) => {
      if (i && i % 4 === 0) doc.addPage();
      const y = 36 + (i % 4) * 180;
      doc.rect(36, y, 540, 168).dash(4, { space: 3 }).stroke().undash();
      const text = (value, size, dy, bold) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size)
        .text(value, 50, y + dy, { width: 350, height: size * 1.4, ellipsis: true });
      text(order.event, 15, 14, true);
      text(t.show, 12, 38);
      text(`Section ${t.section}  |  Row ${t.row}  |  Seat ${t.num}`, 16, 66, true);
      text(t.buyer ? `Name: ${t.buyer}` : '', 12, 98, true);
      text(t.email || '', 10, 118);
      doc.font('Courier').fontSize(12).text(`Ticket ${t.code}`, 50, y + 142);
      if (t.image) try { doc.image(t.image, 418, y + 12, { fit: [144, 144] }); } catch (e) { console.error('picture skipped:', e.message); }
    });
    doc.end();
  });
}

function ticketPage(order, token) {
  return `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Your tickets</title>
<style>body{font:16px system-ui;max-width:560px;margin:auto;padding:14px;background:#fff;color:#111}a.save{display:block;text-align:center;padding:14px;border-radius:10px;background:#3d6df2;color:#fff;font-weight:700;text-decoration:none}
.t{border:2px dashed #555;border-radius:8px;padding:14px;margin:14px 0;overflow-wrap:anywhere}img{max-width:140px;float:right;margin-left:10px}.s{font-size:20px;font-weight:700;margin:8px 0}code{font-size:17px}</style>
<h1>Your tickets</h1><a class="save" href="/tickets/${token}.pdf" download="tickets.pdf">Download PDF</a><p>Keep this link private. Anyone who has it can see these tickets.</p>
${order.tickets.map(t => `<div class="t">${t.imageUrl ? `<img src="${t.imageUrl}" alt="">` : ''}<b>${esc(order.event)}</b><div>${esc(t.show)}</div>
<div class="s">Section ${esc(t.section)} | Row ${esc(t.row)} | Seat ${t.num}</div><div>${t.buyer ? `Name: ${esc(t.buyer)}` : ''}</div><div>${esc(t.email)}</div><code>Ticket ${t.code}</code></div>`).join('')}</html>`;
}

module.exports = { ticketPdf, ticketPage };
