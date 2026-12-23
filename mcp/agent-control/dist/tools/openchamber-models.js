import { stat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { chamberModels } from "../activity/chamber-chat.js";
import { ControllerError } from "../core/errors.js";
export async function openChamberModels(input) {
    const requested = input.repo_dir;
    if (typeof requested !== "string" || !isAbsolute(requested)) {
        throw new ControllerError("repo_dir must be an existing absolute directory.", "validation");
    }
    let directory;
    try {
        directory = await realpath(requested);
        if (!(await stat(directory)).isDirectory())
            throw new Error("not a directory");
    }
    catch {
        throw new ControllerError("repo_dir must be an existing absolute directory.", "validation");
    }
    const models = await chamberModels(directory, undefined, "check_server");
    return {
        repo_dir: directory,
        models: models.map(model => ({
            provider: model.provider,
            id: model.id,
            display_name: model.label,
            ...(model.efforts ? {
                reasoning_variants: model.efforts,
                default_reasoning_variant: model.defaultEffort
            } : {})
        })),
        provider_availability: "listed_in_catalog",
        catalog_availability: "configured",
        account_availability: "unverified"
    };
}
