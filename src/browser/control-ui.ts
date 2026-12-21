import {
  defineControlUiPlugin,
  type ControlUiHost,
  type ControlUiViewContext,
} from "openclaw/plugin-sdk/control-ui";
import { mountNotebookPage } from "./notebook-page.js";
import { NOTEBOOK_PLUGIN_ID } from "./protocol-helpers.js";
import {
  createUnreadController,
  type ControlUiNavigationItemWithAttention,
} from "./unread-controller.js";

export const NOTEBOOK_PAGE_ID = "notebook";

export default defineControlUiPlugin({
  id: NOTEBOOK_PLUGIN_ID,
  activate(host: ControlUiHost) {
    const navItem: ControlUiNavigationItemWithAttention = {
      id: NOTEBOOK_PAGE_ID,
      label: "Notebook",
      page: { id: NOTEBOOK_PAGE_ID },
      icon: "bookOpenText",
      order: 25,
    };
    const unreadController = createUnreadController(host, { navItem });

    const disposers = [
      () => unreadController.dispose(),
      host.ui.registerPage({
        id: NOTEBOOK_PAGE_ID,
        label: "Notebook",
        mount(container: HTMLElement, context: ControlUiViewContext) {
          const mounted = mountNotebookPage({
            container,
            host: context.host,
            initialProps: context.props,
            signal: context.signal,
            presented: context.presented,
            unreadController,
          });
          return {
            update(nextContext: ControlUiViewContext) {
              mounted.update({
                props: nextContext.props,
                presented: nextContext.presented,
              });
            },
            focus() {
              mounted.focus();
            },
            dispose() {
              void mounted.dispose();
            },
          };
        },
      }),
      host.ui.registerNavigation(navItem),
    ];

    unreadController.start();

    return () => {
      for (const dispose of [...disposers].reverse()) {
        dispose();
      }
    };
  },
});
