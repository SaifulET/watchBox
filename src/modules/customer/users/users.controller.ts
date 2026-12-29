import type { Request, Response } from "express";
import { AuthenticationError, ValidationError } from "../../../common/errors/app-error.js";
import { sendSuccess } from "../../../common/utils/api-response.js";
import type { UserService } from "./users.service.js";
import type {
  AvatarUploadUrlInput,
  ConfirmAvatarInput,
  NearbyUsersQueryInput,
  UpdateDarkModeInput,
  UpdateFcmTokenInput,
  UpdatePreferencesInput,
  UpdateProfileInput
} from "./users.validation.js";
import { nearbyUsersQuerySchema } from "./users.validation.js";

const actorId = (req: Request): string => {
  if (!req.auth) {
    throw new AuthenticationError();
  }
  return req.auth.id;
};

export class UserController {
  public constructor(private readonly service: UserService) {}

  public me = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.getMe(actorId(req)));
  };

  public nearby = async (req: Request, res: Response): Promise<void> => {
    const query: NearbyUsersQueryInput = nearbyUsersQuerySchema.parse(req.query);
    sendSuccess(res, req.requestId, await this.service.listNearby(query));
  };

  public updateMe = async (req: Request, res: Response): Promise<void> => {
    let input = (req.body ?? {}) as UpdateProfileInput;
    if (req.file) {
      const avatarResult = await this.service.uploadAvatar(actorId(req), req.file);
      input = { ...input };
      if (avatarResult.avatarUrl) {
        input.avatarUrl = avatarResult.avatarUrl;
      }
      if (avatarResult.avatarKey) {
        input.avatarKey = avatarResult.avatarKey;
      }
    }
    if (Object.keys(input).length === 0) {
      throw new ValidationError([
        {
          path: "profile",
          message: "At least one profile field or image is required."
        }
      ]);
    }
    sendSuccess(
      res,
      req.requestId,
      await this.service.updateMe(actorId(req), input)
    );
  };

  public deleteMe = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.deleteMe(actorId(req)));
  };

  public activity = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.getActivity(actorId(req)));
  };

  public stats = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.getStats(actorId(req)));
  };

  public preferences = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.getPreferences(actorId(req)));
  };

  public darkMode = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.getDarkMode(actorId(req)));
  };

  public updateDarkMode = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(
      res,
      req.requestId,
      await this.service.updateDarkMode(actorId(req), req.body as UpdateDarkModeInput)
    );
  };

  public updateFcmToken = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(
      res,
      req.requestId,
      await this.service.updateFcmToken(actorId(req), req.body as UpdateFcmTokenInput)
    );
  };

  public removeFcmDevice = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(
      res,
      req.requestId,
      await this.service.removeFcmDevice(actorId(req), req.params.deviceId ?? "")
    );
  };

  public updatePreferences = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(
      res,
      req.requestId,
      await this.service.updatePreferences(actorId(req), req.body as UpdatePreferencesInput)
    );
  };

  public avatarUploadUrl = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(
      res,
      req.requestId,
      await this.service.createAvatarUploadUrl(actorId(req), req.body as AvatarUploadUrlInput)
    );
  };

  public uploadAvatar = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.uploadAvatar(actorId(req), req.file));
  };

  public avatar = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.getAvatar(actorId(req)));
  };

  public confirmAvatar = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(
      res,
      req.requestId,
      await this.service.confirmAvatar(actorId(req), req.body as ConfirmAvatarInput)
    );
  };

  public deleteAvatar = async (req: Request, res: Response): Promise<void> => {
    sendSuccess(res, req.requestId, await this.service.deleteAvatar(actorId(req)));
  };
}
