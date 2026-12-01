import { jsPDF } from 'jspdf'
import { drawLetterhead, drawPageFooters } from '@/lib/pdf/letterhead'
import { documentLines, templates } from './model'
import type { Fields, Kind } from './model'

export function renderPdf(kind: Kind, fields: Fields, draft: boolean) {
  const lines = documentLines(kind, fields)
  const doc = new jsPDF({ unit: 'pt', format: 'a4', compress: true })
  const margin = 48
  function header() {
    const top = drawLetterhead(doc)
    doc.setFont('helvetica','bold').setFontSize(17)
    doc.text(templates[kind].name + (draft ? ' (draft)' : ''), margin, top + 6)
    doc.setFont('helvetica','normal').setFontSize(11)
    return top + 35
  }
  let y = header()
  for (const paragraph of lines) {
    const wrapped: string[] = doc.splitTextToSize(paragraph || ' ', doc.internal.pageSize.getWidth() - 2 * margin)
    for (const line of wrapped) {
      if (y > doc.internal.pageSize.getHeight() - 60) { doc.addPage(); y = header() }
      doc.text(line, margin, y)
      y += 16
    }
  }
  drawPageFooters(doc)
  return doc.output('blob')
}
