import { describe, expect, it } from "vitest";
import { parseXml, serializeXml, XmlError } from "../../src/score/xmltree";

describe("xmltree XXE and entity expansion hardening", () => {
  it("parses predefined XML entities and numeric character references", () => {
    const doc = parseXml(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<root attr="&lt;&gt;&amp;&quot;&apos;">&#65;&#x42;&#x1F3B5;</root>',
    );
    expect(doc.documentElement.getAttribute("attr")).toBe('<>&"\'');
    expect(doc.documentElement.textContent).toBe("AB🎵");
    expect(serializeXml(doc)).toContain("&lt;&gt;&amp;&quot;'");
  });

  it("allows standard MusicXML PUBLIC DOCTYPE without external fetches or subsets", () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n' +
      '<score-partwise version="3.1"><part-list/></score-partwise>';
    const doc = parseXml(xml);
    expect(doc.documentElement.tagName).toBe("score-partwise");
  });

  it("rejects <!ENTITY declarations inside DOCTYPE internal subsets (Billion Laughs / XXE)", () => {
    const billionLaughs =
      '<?xml version="1.0"?>' +
      '<!DOCTYPE lolz [' +
      '<!ENTITY lol "lol">' +
      '<!ENTITY lol2 "&lol;&lol;&lol;">' +
      "]><lolz>&lol2;</lolz>";
    expect(() => parseXml(billionLaughs)).toThrow(XmlError);

    const externalEntity =
      '<?xml version="1.0"?>' +
      '<!DOCTYPE score-partwise [' +
      '<!ENTITY xxe SYSTEM "file:///etc/passwd">' +
      "]><score-partwise>&xxe;</score-partwise>";
    expect(() => parseXml(externalEntity)).toThrow(XmlError);

    const mixedWithPublic =
      '<?xml version="1.0"?>' +
      '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd" [' +
      '<!ENTITY xxe "bad">' +
      "]><score-partwise>&xxe;</score-partwise>";
    expect(() => parseXml(mixedWithPublic)).toThrow(XmlError);
  });

  it("rejects standalone <!ENTITY declarations outside DOCTYPE and custom entities", () => {
    expect(() => parseXml('<!ENTITY foo "bar"><root/>')).toThrow(XmlError);
    expect(() => parseXml('<root><!ENTITY foo "bar"/></root>')).toThrow(XmlError);
    expect(() => parseXml('<root/><!ENTITY foo "bar">')).toThrow(XmlError);
    expect(() => parseXml("<root>&custom;</root>")).toThrow(XmlError);
    expect(() => parseXml('<root a="&custom;"/>')).toThrow(XmlError);
  });

  it("rejects SYSTEM DTDs, arbitrary PUBLIC DTDs, internal subsets, and NUL char refs", () => {
    expect(() => parseXml('<!DOCTYPE score-partwise SYSTEM "http://evil.example/a.dtd"><score-partwise/>')).toThrow(XmlError);
    expect(() => parseXml('<!DOCTYPE root PUBLIC "-//Evil//DTD//" "http://evil.example/a.dtd"><root/>')).toThrow(XmlError);
    expect(() => parseXml('<!DOCTYPE score-partwise [<!ELEMENT score-partwise ANY>]><score-partwise/>')).toThrow(XmlError);
    expect(() => parseXml("<root>&#0;</root>")).toThrow(XmlError);
    expect(() => parseXml("<root>&#x0;</root>")).toThrow(XmlError);
  });
});
