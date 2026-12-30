import i18n from '../i18n.js';
import { useStore } from '../store/index.js';
import { api } from './api.js';
import { applyMarkRead } from './markRead.js';

// Open a specific message by id (fetch → cache → select). Shared by the on-load
// deep-link path, the service-worker notification-tap path and the new-mail toast so
// they all behave identically.
export function openMessageById(id) {
  // resolveMessage matches the stable Message-ID header first, then the UUID — so a link
  // still opens after the email was moved to another folder (#270). Legacy/notification
  // links carry the UUID and resolve via the fallback.
  return api.resolveMessage(id)
    .then(msg => {
      // threadMessages is not cleared by setMessages(), so storing the message
      // here keeps it available to MessagePane even after the message list loads
      // a different folder's page (which would evict it from the main array).
      useStore.getState().setThreadMessages(`__dl_${msg.id}`, [msg]);
      useStore.getState().setSelectedMessage(msg.id);
      // Either one would keep covering the message that was just selected.
      useStore.getState().setShowContacts(false);
      useStore.getState().setMobileSidebarOpen(false);
      // Opening directly bypasses the list/pane selectAndMarkRead — so mark it read
      // here too, including the pending-read guard that stops a concurrent sync from
      // reverting the optimistic flag. It is an explicit open, so it marks read
      // immediately rather than honoring markReadDelay, but it still respects the
      // manual preference.
      if (useStore.getState().markReadBehavior === 'manual') return;
      applyMarkRead(msg);
    })
    .catch(err => {
      console.warn('Deep link message not found:', err.message);
      useStore.getState().addNotification({ type: 'error', title: i18n.t('notifications.openFailed') });
    });
}
