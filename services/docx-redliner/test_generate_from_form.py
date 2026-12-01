#!/usr/bin/env python3
"""Tests for generated form DOCX menu formatting."""

import os
import tempfile

from docx import Document

from generate_from_form import populate_template, strip_lone_surrogates


def test_populate_template_preserves_strong_dish_name_runs():
    template = Document()
    template.add_paragraph("MENU")

    with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as template_file:
        template.save(template_file.name)
        template_path = template_file.name

    with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as output_file:
        output_path = output_file.name

    try:
        populate_template(
            template_path,
            {
                "projectName": "Dinner Menu",
                "property": "Test Property",
                "size": "8.5 x 11 inches",
                "orientation": "Portrait",
                "dateNeeded": "2026-06-04",
                "menuContent": "Guacamole - fresh avocado / lime / cilantro D,G 12",
                "menuContentHtml": "<p><strong>Guacamole</strong> - fresh avocado / lime / cilantro D,G 12</p>",
                "allergens": "",
                "footerText": "",
                "shouldAddRawNotice": False,
            },
            output_path,
        )

        generated = Document(output_path)
        menu_paragraph = next(
            paragraph
            for paragraph in generated.paragraphs
            if paragraph.text.startswith("Guacamole")
        )

        assert menu_paragraph.runs[0].text == "Guacamole"
        assert menu_paragraph.runs[0].bold is True
        assert "".join(run.text for run in menu_paragraph.runs[1:]).startswith(
            " - fresh avocado"
        )
        assert all(run.bold is not True for run in menu_paragraph.runs[1:])
    finally:
        for path in (template_path, output_path):
            if os.path.exists(path):
                os.unlink(path)


def test_strip_lone_surrogates_allows_docx_save_with_half_emoji():
    import json

    form_data = strip_lone_surrogates(json.loads(
        '{"menuContentHtml": "<p>SLEEPING DRAGON 75 <span class=\\"persistent-del\\">\\udf36</span>'
        '<span class=\\"persistent-ins\\">\\ud83c\\udf36</span></p>", "approvals": [{"name": "x\\ud83c"}]}'
    ))
    assert form_data["approvals"][0]["name"] == "x"
    assert "\ud83c\udf36" not in form_data["menuContentHtml"]
    assert "\U0001F336" in form_data["menuContentHtml"]

    template = Document()
    template.add_paragraph("MENU")
    with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as template_file:
        template.save(template_file.name)
        template_path = template_file.name
    with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as output_file:
        output_path = output_file.name
    try:
        populate_template(template_path, {"projectName": "Bev", "property": "P", **form_data}, output_path)
        text = "\n".join(p.text for p in Document(output_path).paragraphs)
        assert "SLEEPING DRAGON 75 \U0001F336" in text
    finally:
        os.remove(template_path)
        os.remove(output_path)
