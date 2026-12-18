"""
Builds the LibreOffice fixtures of the knowledge tests (T13) with LibreOffice itself, through UNO:

  libreoffice.docx          headings, numbered sections, a table, a tab, a line break, an embedded chart
  libreoffice-tracked.docx  the same text with recorded changes (an insertion and a deletion)
  libreoffice.pdf           the first document exported to PDF with bookmarks; headers and footers repeat

Synthetic text only. Run it with the system Python that ships with LibreOffice (pyuno):

  python3 make-libreoffice.py <work dir>

then post-process with Ghostscript as make-pdf.sh says. The outputs are committed; CI never runs this.
"""

import os
import subprocess
import sys
import time

import uno
from com.sun.star.beans import PropertyValue
from com.sun.star.connection import NoConnectException
from com.sun.star.text.ControlCharacter import PARAGRAPH_BREAK, LINE_BREAK
from com.sun.star.style.BreakType import PAGE_BEFORE

out = os.path.abspath(sys.argv[1])
here = os.path.dirname(os.path.abspath(__file__))


def prop(name, value):
    p = PropertyValue()
    p.Name = name
    p.Value = value
    return p


profile = os.path.join(out, "lo-profile")
soffice = subprocess.Popen(
    [
        "soffice",
        "--headless",
        "--invisible",
        "--norestore",
        "--nolockcheck",
        "-env:UserInstallation=file://" + profile,
        "--accept=pipe,name=mezqfixtures;urp;",
    ],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
try:
    local = uno.getComponentContext()
    resolver = local.ServiceManager.createInstanceWithContext(
        "com.sun.star.bridge.UnoUrlResolver", local
    )
    for _ in range(60):
        try:
            ctx = resolver.resolve(
                "uno:pipe,name=mezqfixtures;urp;StarOffice.ComponentContext"
            )
            break
        except NoConnectException:
            time.sleep(0.5)
    else:
        raise SystemExit("LibreOffice did not start")
    desktop = ctx.ServiceManager.createInstanceWithContext(
        "com.sun.star.frame.Desktop", ctx
    )

    def build(tracked):
        doc = desktop.loadComponentFromURL(
            "private:factory/swriter", "_blank", 0, (prop("Hidden", True),)
        )
        style = doc.StyleFamilies.getByName("PageStyles").getByName("Standard")
        style.HeaderIsOn = True
        style.HeaderText.setString(
            "PNT-QA-014 · Investigación de desviaciones · Uso interno"
        )
        style.FooterIsOn = True
        style.FooterText.setString("Documento sintético para pruebas")
        text = doc.Text
        cur = text.createTextCursor()

        def para(s, style="Standard", page_break=False):
            cur.ParaStyleName = style
            if page_break:
                cur.BreakType = PAGE_BEFORE
            text.insertString(cur, s, False)
            text.insertControlCharacter(cur, PARAGRAPH_BREAK, False)
            cur.BreakType = uno.Enum("com.sun.star.style.BreakType", "NONE")

        para("Procedimiento de investigación de desviaciones", "Title")
        para("Versión 3. Documento sintético: no describe ninguna planta real.")
        para("1 Objeto", "Heading 1", page_break=True)
        para(
            "Este procedimiento describe cómo se investiga una desviación de las buenas prácticas de fabricación, "
            "desde su registro hasta la propuesta de acciones correctivas y preventivas (CAPA)."
        )
        para(
            "La investigación identifica la causa raíz con métodos estructurados y documenta la evaluación del impacto "
            "sobre la calidad del producto y la seguridad del paciente."
        )
        para("2 Alcance", "Heading 1")
        para(
            "Aplica a las desviaciones de fabricación, acondicionamiento y control de calidad de medicamentos de uso humano."
        )
        para("3 Responsabilidades", "Heading 1", page_break=True)
        para("3.1 Garantía de calidad", "Heading 2")
        cur.ParaStyleName = "Standard"
        text.insertString(cur, "Clasificación:\tcrítica, mayor o menor.", False)
        text.insertControlCharacter(cur, LINE_BREAK, False)
        text.insertString(cur, "Plazo de cierre: 30 días naturales.", False)
        text.insertControlCharacter(cur, PARAGRAPH_BREAK, False)
        para("3.2 Producción", "Heading 2")
        para(
            "Producción registra la desviación el mismo día en que se detecta y conserva las muestras afectadas."
        )
        table = doc.createInstance("com.sun.star.text.TextTable")
        table.initialize(3, 2)
        text.insertTextContent(cur, table, False)
        for cell, value in (
            ("A1", "Clasificación"),
            ("B1", "Plazo"),
            ("A2", "Crítica"),
            ("B2", "15 días"),
            ("A3", "Mayor"),
            ("B3", "30 días"),
        ):
            table.getCellByName(cell).setString(value)
        para("4 Tendencias", "Heading 1", page_break=True)
        para("El gráfico siguiente resume las desviaciones registradas por trimestre.")
        chart = doc.createInstance("com.sun.star.text.TextEmbeddedObject")
        chart.CLSID = "12dcae26-281f-416f-a234-c3086127382e"
        chart.Name = "Tendencia"
        size = uno.createUnoStruct("com.sun.star.awt.Size")
        size.Width, size.Height = 12000, 6000
        chart.Size = size
        text.insertTextContent(cur, chart, False)
        text.insertControlCharacter(cur, PARAGRAPH_BREAK, False)
        para(
            "Las tendencias se revisan cada trimestre en la revisión de la calidad del producto."
        )
        if tracked:
            doc.RecordChanges = True
            end = text.createTextCursor()
            end.gotoEnd(False)
            end.ParaStyleName = "Standard"
            text.insertString(end, "Texto añadido con control de cambios.", False)
            # Selects the words to delete in the scope paragraph and removes them while recording.
            search = doc.createSearchDescriptor()
            search.SearchString = (
                "de fabricación, acondicionamiento y control de calidad "
            )
            found = doc.findFirst(search)
            found.setString("")
        return doc

    for tracked, name in ((False, "libreoffice"), (True, "libreoffice-tracked")):
        doc = build(tracked)
        doc.storeToURL(
            uno.systemPathToFileUrl(os.path.join(here, name + ".docx")),
            (prop("FilterName", "MS Word 2007 XML"),),
        )
        if not tracked:
            data = uno.Any(
                "[]com.sun.star.beans.PropertyValue",
                tuple([prop("ExportBookmarks", True), prop("UseTaggedPDF", False)]),
            )
            doc.storeToURL(
                uno.systemPathToFileUrl(os.path.join(out, "libreoffice-raw.pdf")),
                (prop("FilterName", "writer_pdf_Export"), prop("FilterData", data)),
            )
        doc.close(True)
    desktop.terminate()
finally:
    try:
        soffice.wait(timeout=30)
    except subprocess.TimeoutExpired:
        soffice.kill()
