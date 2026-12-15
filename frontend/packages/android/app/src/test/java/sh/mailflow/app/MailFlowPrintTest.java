package sh.mailflow.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class MailFlowPrintTest {
    @Test
    public void onlyPdfFilesAndImagesArePrintable() {
        assertTrue(MailFlowPrint.isPrintable("application/pdf"));
        assertTrue(MailFlowPrint.isPrintable("image/png"));
        assertTrue(MailFlowPrint.isPrintable("image/jpeg"));
        assertFalse(MailFlowPrint.isPrintable("text/html"));
        assertFalse(MailFlowPrint.isPrintable("application/octet-stream"));
        assertFalse(MailFlowPrint.isPrintable(""));
        assertFalse(MailFlowPrint.isPrintable(null));
    }

    @Test
    public void aLargeImageIsDecodedSmallerAndASmallOneWhole() {
        assertEquals(1, MailFlowPrint.sampleSize(800, 600));
        assertEquals(1, MailFlowPrint.sampleSize(2560, 1920));
        assertEquals(2, MailFlowPrint.sampleSize(4000, 3000));
        assertEquals(4, MailFlowPrint.sampleSize(8000, 6000));
        assertEquals(8, MailFlowPrint.sampleSize(12000, 9000));
        assertEquals(4, MailFlowPrint.sampleSize(3000, 8192));
    }
}
