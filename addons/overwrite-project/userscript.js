import { errText, lookup, upload } from "./uploader.js";

export default async function ({ addon, console, msg }) {
  const { redux } = addon.tab;

  const username = await addon.auth.fetchUsername();
  if (!username) return;

  await redux.waitForState((state) => state.preview.status.project === "FETCHED");
  const projectAuthor = redux.state.preview.projectInfo.author?.username;
  if (!projectAuthor || projectAuthor.toLowerCase() !== username.toLowerCase()) return;

  const overwriteButton = document.createElement("button");
  overwriteButton.innerText = msg("overwrite");
  overwriteButton.className = "button action-button sa-overwrite-button";
  overwriteButton.id = "sa-overwrite-button";
  overwriteButton.title = msg("overwrite-title");

  function openModal() {
    const projectId = window.location.pathname.split("/")[2];
    if (!projectId) return;

    const { backdrop, container, content, closeButton: headerCloseButton, remove } = addon.tab.createModal(
      msg("modal-title"),
      { isOpen: true }
    );
    container.classList.add("sa-overwrite-modal");
    content.classList.add("sa-overwrite-modal-content");

    const desc = Object.assign(document.createElement("p"), {
      className: "sa-overwrite-description",
      textContent: msg("modal-description"),
    });
    content.appendChild(desc);

    const fileInput = Object.assign(document.createElement("input"), {
      type: "file",
      accept: ".sb3,.zip",
      hidden: true,
    });
    const dropLabel = Object.assign(document.createElement("span"), {
      className: "sa-overwrite-drop-label",
      textContent: msg("drop-zone"),
    });
    const dropZone = Object.assign(document.createElement("label"), {
      className: "sa-overwrite-drop",
    });
    dropZone.append(dropLabel, fileInput);
    content.appendChild(dropZone);

    const progressBar = Object.assign(document.createElement("div"), {
      className: "sa-overwrite-progress",
      hidden: true,
    });
    const progressFill = document.createElement("div");
    progressFill.className = "sa-overwrite-progress-fill";
    progressBar.appendChild(progressFill);
    content.appendChild(progressBar);

    const statusEl = Object.assign(document.createElement("div"), {
      className: "sa-overwrite-status",
      hidden: true,
    });
    content.appendChild(statusEl);

    const buttonRow = Object.assign(document.createElement("div"), {
      className: "flex-row action-buttons sa-overwrite-buttons",
    });
    const cancelButton = Object.assign(document.createElement("button"), {
      className: "button action-button white",
      textContent: msg("cancel"),
    });
    const submitButton = Object.assign(document.createElement("button"), {
      className: "button action-button sa-overwrite-submit",
      textContent: msg("upload-and-save"),
      disabled: true,
    });
    buttonRow.append(cancelButton, submitButton);
    content.appendChild(buttonRow);

    let selectedFile = null;
    let isUploading = false;
    let known = null;
    let userPromise = null;

    const setStatus = (text, cls) => {
      statusEl.hidden = !text;
      statusEl.className = "sa-overwrite-status" + (cls ? " " + cls : "");
      statusEl.textContent = text;
    };

    const getUser = () => {
      if (!userPromise) {
        userPromise = addon.auth.fetchXToken().then((token) => (token ? { username, token } : null));
      }
      return userPromise;
    };

    // Start looking up project info & saved assets in the background as soon as the modal opens.
    getUser()
      .then((user) => {
        if (user) {
          known = lookup(projectId, user);
          known.info.catch(() => {});
        }
      })
      .catch(() => {});

    const setFile = (f) => {
      if (!f || isUploading) return;
      selectedFile = f;
      dropZone.classList.add("has-file");
      dropLabel.textContent = f.name;
      submitButton.disabled = false;
      setStatus("", "");
      progressBar.hidden = true;
    };

    fileInput.onchange = () => setFile(fileInput.files[0]);
    dropZone.ondragover = (e) => {
      e.preventDefault();
      if (!isUploading) dropZone.classList.add("drag-over");
    };
    dropZone.ondragleave = () => dropZone.classList.remove("drag-over");
    dropZone.ondrop = (e) => {
      e.preventDefault();
      dropZone.classList.remove("drag-over");
      setFile(e.dataTransfer.files[0]);
    };

    const closeModal = () => {
      if (isUploading) return;
      remove();
    };
    backdrop.addEventListener("click", closeModal);
    headerCloseButton.addEventListener("click", closeModal);
    cancelButton.addEventListener("click", closeModal);

    submitButton.onclick = async () => {
      if (!selectedFile || isUploading) return;
      isUploading = true;
      submitButton.disabled = true;
      cancelButton.disabled = true;
      fileInput.disabled = true;
      submitButton.textContent = msg("uploading");
      progressBar.hidden = false;
      progressFill.style.width = "0%";
      progressFill.className = "sa-overwrite-progress-fill";

      try {
        const user = await getUser();
        if (!user) throw new Error(msg("auth-error"));
        if (!known || known.pid !== projectId) known = lookup(projectId, user);

        await upload({
          file: selectedFile,
          projectId,
          user,
          known,
          log: (t) => setStatus(t, ""),
          progress: (f) => {
            progressFill.style.width = `${Math.round(f * 100)}%`;
          },
        });

        progressFill.classList.add("ok");
        setStatus(msg("saved-reloading"), "ok");
        setTimeout(() => location.reload(), 300);
      } catch (e) {
        progressFill.style.width = "100%";
        progressFill.classList.add("err");
        setStatus(errText(e), "err");
        isUploading = false;
        submitButton.disabled = false;
        cancelButton.disabled = false;
        fileInput.disabled = false;
        submitButton.textContent = msg("upload-and-save");
      }
    };
  }

  overwriteButton.onclick = openModal;

  function addButton() {
    const shared = redux.state.preview.projectInfo.is_published;
    addon.tab.appendToSharedSpace({
      space: shared ? "afterCopyLinkButton" : "beforeProjectActionButtons",
      element: overwriteButton,
      order: shared ? 0 : 2,
    });
  }

  addButton();
  addon.tab.displayNoneWhileDisabled(overwriteButton);

  while (true) {
    await addon.tab.waitForElement(".flex-row.subactions > .flex-row.action-buttons", {
      markAsSeen: true,
      reduxEvents: [
        "scratch-gui/mode/SET_PLAYER",
        "fontsLoaded/SET_FONTS_LOADED",
        "scratch-gui/locales/SELECT_LOCALE",
      ],
      resizeEvent: true,
      reduxCondition: (state) => state.scratchGui.mode.isPlayerOnly,
    });
    addButton();
  }
}
