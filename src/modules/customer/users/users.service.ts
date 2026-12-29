import { randomUUID } from "node:crypto";
import { S3ServiceException } from "@aws-sdk/client-s3";
import {
  ConflictError,
  ExternalServiceError,
  ResourceNotFoundError
} from "../../../common/errors/app-error.js";
import type { DomainEventPublisher } from "../../../common/services/domain-event-publisher.js";
import { getStorageConfig } from "../../../config/storage.config.js";
import {
  assertObjectExists,
  createPresignedPutUrl,
  getObjectUrl,
  getReadableObjectUrl,
  uploadObject
} from "../../../infrastructure/storage/s3-storage.js";
import type { RedisClient } from "../../../infrastructure/redis/client.js";
import { CustomerAccountRepository } from "../auth/auth.repository.js";
import type { CustomerAccountDocument } from "../auth/auth.model.js";
import type {
  AvatarUploadUrlInput,
  ConfirmAvatarInput,
  NearbyUsersQueryInput,
  UpdateDarkModeInput,
  UpdateFcmTokenInput,
  UpdatePreferencesInput,
  UpdateProfileInput
} from "./users.validation.js";
import { UserRepository, type NearbyCustomerAccount } from "./users.repository.js";
import type {
  CustomerAvatar,
  CustomerProfile,
  CustomerStats,
  DarkModePreference,
  NearbyCustomerProfile
} from "./users.types.js";

type UserServiceDependencies = {
  events: DomainEventPublisher;
  redis?: RedisClient;
  users?: UserRepository;
  customers?: CustomerAccountRepository;
};

const nearbySearchRadiusMeters = 5000;

const serializeProfile = (account: CustomerAccountDocument | NearbyCustomerAccount): CustomerProfile => {
  const profile: CustomerProfile = {
    id: account._id.toString(),
    email: account.email,
    displayName: account.displayName,
    status: account.status,
    emailVerified: account.emailVerified,
    darkMode: Boolean(account.darkMode),
    preferences: {
      currency: account.preferences.currency
    },
    createdAt: account.createdAt.toISOString(),
    updatedAt: account.updatedAt.toISOString()
  };
  if (typeof account.latitude === "number") {
    profile.latitude = account.latitude;
  }
  if (typeof account.longitude === "number") {
    profile.longitude = account.longitude;
  }
  if (account.phone) {
    profile.phone = account.phone;
  }
  if (account.country) {
    profile.country = account.country;
  }
  if (account.avatarKey) {
    profile.avatarKey = account.avatarKey;
  }
  if (account.avatarUrl) {
    profile.avatarUrl = account.avatarUrl;
  }
  return profile;
};

const imageExtensionByContentType: Record<AvatarUploadUrlInput["contentType"], string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif"
};

const imageExtensionFromMimeType = (mimeType: string): string => {
  if (mimeType in imageExtensionByContentType) {
    return imageExtensionByContentType[mimeType as AvatarUploadUrlInput["contentType"]];
  }
  throw new ConflictError("Only image/jpeg, image/png, image/webp, and image/gif uploads are supported.");
};

export class UserService {
  private readonly users: UserRepository;
  private readonly customers: CustomerAccountRepository;

  public constructor(private readonly dependencies: UserServiceDependencies) {
    this.users = dependencies.users ?? new UserRepository();
    this.customers = dependencies.customers ?? new CustomerAccountRepository();
  }

  public async getMe(userId: string): Promise<CustomerProfile> {
    const account = await this.requireAccount(userId);
    return serializeProfile(account);
  }

  public async listNearby(input: NearbyUsersQueryInput): Promise<NearbyCustomerProfile[]> {
    const accounts = await this.users.findNearby(
      input.latitude,
      input.longitude,
      nearbySearchRadiusMeters
    );
    return accounts.map((account) => ({
      ...serializeProfile(account),
      distanceMeters: Math.round(account.distanceMeters)
    }));
  }

  public async updateMe(userId: string, input: UpdateProfileInput): Promise<CustomerProfile> {
    const { latitude, longitude, ...fields } = input;
    const update: Record<string, unknown> = { ...fields };
    if (latitude !== undefined && longitude !== undefined) {
      update.latitude = latitude;
      update.longitude = longitude;
      update.location = { type: "Point", coordinates: [longitude, latitude] };
    }
    const updated = await this.users.updateById(userId, { $set: update });
    if (!updated) {
      throw new ResourceNotFoundError("User profile not found.");
    }
    await this.publish("customer.profile-updated", userId, { fields: Object.keys(input) });
    return serializeProfile(updated);
  }

  public async deleteMe(userId: string): Promise<{ deleted: true }> {
    await this.requireAccount(userId);
    const sessionIds = await this.users.listSessionIds(userId);
    const deleted = await this.users.deleteById(userId);
    if (!deleted) {
      throw new ResourceNotFoundError("User profile not found.");
    }
    await Promise.all([
      this.users.deleteSessions(userId),
      this.users.deleteAccountTokens(userId),
      ...sessionIds.map((sessionId) => this.dependencies.redis?.del(`session:customer:${sessionId}`))
    ]);
    await this.publish("customer.deleted", userId, {});
    return { deleted: true };
  }

  public async getActivity(userId: string) {
    const account = await this.requireAccount(userId);
    const [activeSessions, recentSessions] = await Promise.all([
      this.users.countActiveSessions(userId),
      this.users.listRecentSessions(userId, 10)
    ]);
    return {
      lastLoginAt: account.lastLoginAt?.toISOString() ?? null,
      activeSessions,
      recentSessions: recentSessions.map((session) => ({
        id: session._id.toString(),
        ipAddress: session.ipAddress ?? null,
        userAgent: session.userAgent ?? null,
        revoked: Boolean(session.revokedAt),
        createdAt: session.createdAt.toISOString()
      }))
    };
  }

  public async getStats(userId: string): Promise<CustomerStats> {
    await this.requireAccount(userId);
    const [listings, orders, savedSearches, watchlists] = await Promise.all([
      this.users.countOwnedDocuments("listings", userId),
      this.users.countOwnedDocuments("orders", userId),
      this.users.countOwnedDocuments("savedsearches", userId),
      this.users.countOwnedDocuments("watchlists", userId)
    ]);
    return { listings, orders, savedSearches, watchlists };
  }

  public async getPreferences(userId: string): Promise<CustomerProfile["preferences"]> {
    const account = await this.requireAccount(userId);
    return { currency: account.preferences.currency };
  }

  public async getDarkMode(userId: string): Promise<DarkModePreference> {
    const account = await this.requireAccount(userId);
    return { darkMode: Boolean(account.darkMode) };
  }

  public async updateDarkMode(
    userId: string,
    input: UpdateDarkModeInput
  ): Promise<DarkModePreference> {
    const updated = await this.users.updateById(userId, { $set: { darkMode: input.darkMode } });
    if (!updated) {
      throw new ResourceNotFoundError("User profile not found.");
    }
    await this.publish("customer.dark-mode-updated", userId, { darkMode: input.darkMode });
    return { darkMode: Boolean(updated.darkMode) };
  }

  public async updateFcmToken(userId: string, input: UpdateFcmTokenInput) {
    const account = await this.requireAccount(userId);
    const now = new Date();
    const existingDevices = Array.isArray(account.fcmDevices) ? account.fcmDevices : [];
    const filtered = existingDevices.filter(
      (device) =>
        device.token !== input.fcmToken &&
        (!input.deviceId || device.deviceId !== input.deviceId)
    );
    const nextEntry: {
      token: string;
      platform?: string;
      deviceId?: string;
      updatedAt: Date;
    } = {
      token: input.fcmToken,
      updatedAt: now
    };
    if (input.platform) {
      nextEntry.platform = input.platform;
    }
    if (input.deviceId) {
      nextEntry.deviceId = input.deviceId;
    }
    filtered.push(nextEntry);
    const devices = filtered.slice(-10);

    const updated = await this.users.updateById(userId, {
      $set: {
        fcmToken: input.fcmToken,
        fcmDevices: devices
      }
    });
    if (!updated) {
      throw new ResourceNotFoundError("User profile not found.");
    }
    await this.publish("customer.fcm-token-updated", userId, {
      platform: input.platform ?? null,
      deviceId: input.deviceId ?? null
    });
    return {
      updated: true,
      fcmToken: updated.fcmToken ?? input.fcmToken,
      deviceId: input.deviceId ?? null,
      platform: input.platform ?? null,
      deviceCount: devices.length
    };
  }

  public async removeFcmDevice(userId: string, deviceIdOrToken: string) {
    const account = await this.requireAccount(userId);
    const existingDevices = Array.isArray(account.fcmDevices) ? account.fcmDevices : [];
    const remaining = existingDevices.filter(
      (device) => device.deviceId !== deviceIdOrToken && device.token !== deviceIdOrToken
    );
    const nextPrimary = remaining.at(-1)?.token;
    const update: Record<string, unknown> = {
      $set: { fcmDevices: remaining }
    };
    if (nextPrimary) {
      (update.$set as Record<string, unknown>).fcmToken = nextPrimary;
    } else if (account.fcmToken === deviceIdOrToken || remaining.length === 0) {
      update.$unset = { fcmToken: "" };
    }
    await this.users.updateById(userId, update);
    return { deleted: true, deviceId: deviceIdOrToken, deviceCount: remaining.length };
  }

  public async updatePreferences(
    userId: string,
    input: UpdatePreferencesInput
  ): Promise<CustomerProfile["preferences"]> {
    const update: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      update[`preferences.${key}`] = value;
    }
    const updated = await this.users.updateById(userId, { $set: update });
    if (!updated) {
      throw new ResourceNotFoundError("User profile not found.");
    }
    await this.publish("customer.preferences-updated", userId, { fields: Object.keys(input) });
    return { currency: updated.preferences.currency };
  }

  public async createAvatarUploadUrl(userId: string, input: AvatarUploadUrlInput): Promise<{
    avatarKey: string;
    uploadUrl: string;
    avatarUrl: string;
    method: "PUT";
    headers: {
      "Content-Type": string;
    };
    expiresInSeconds: number;
  }> {
    await this.requireAccount(userId);
    const storage = getStorageConfig();
    const expiresInSeconds = 900;
    const contentType = input.contentType;
    const avatarKey = `avatars/${userId}/${randomUUID()}.${imageExtensionByContentType[contentType]}`;
    const uploadUrl =
      storage.provider === "local"
        ? getObjectUrl(avatarKey)
        : await createPresignedPutUrl({
            key: avatarKey,
            contentType,
            expiresInSeconds
          });

    return {
      avatarKey,
      uploadUrl,
      avatarUrl: await getReadableObjectUrl(avatarKey),
      method: "PUT",
      headers: {
        "Content-Type": contentType
      },
      expiresInSeconds
    };
  }

  public async getAvatar(userId: string): Promise<CustomerAvatar> {
    const account = await this.requireAccount(userId);
    return {
      avatarKey: account.avatarKey ?? null,
      avatarUrl: account.avatarKey
        ? await getReadableObjectUrl(account.avatarKey)
        : (account.avatarUrl ?? null)
    };
  }

  public async uploadAvatar(
    userId: string,
    file: Express.Multer.File | undefined
  ): Promise<CustomerProfile> {
    await this.requireAccount(userId);
    if (!file) {
      throw new ConflictError("Image file is required.");
    }

    const avatarKey = `avatars/${userId}/${randomUUID()}.${imageExtensionFromMimeType(file.mimetype)}`;
    let avatarUrl: string;
    try {
      avatarUrl = await uploadObject({
        key: avatarKey,
        body: file.buffer,
        contentType: file.mimetype
      });
    } catch {
      throw new ExternalServiceError("Unable to upload the avatar image to object storage.");
    }

    const updated = await this.customers.updateById(userId, {
      $set: { avatarKey, avatarUrl }
    });
    if (!updated) {
      throw new ResourceNotFoundError("User profile not found.");
    }

    await this.publish("customer.avatar-uploaded", userId, { avatarKey, avatarUrl });
    return serializeProfile(updated);
  }

  public async confirmAvatar(userId: string, input: ConfirmAvatarInput): Promise<CustomerProfile> {
    if (!input.avatarKey.startsWith(`avatars/${userId}/`)) {
      throw new ConflictError("Avatar key does not belong to the current user.");
    }

    const storage = getStorageConfig();
    if (storage.provider !== "local") {
      try {
        await assertObjectExists(input.avatarKey);
      } catch (error) {
        if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
          throw new ResourceNotFoundError("Uploaded avatar image was not found in object storage.");
        }
        throw new ExternalServiceError("Unable to verify the uploaded avatar image in object storage.");
      }
    }

    const avatarUrl = await getReadableObjectUrl(input.avatarKey);
    const updated = await this.customers.updateById(userId, {
      $set: { avatarKey: input.avatarKey, avatarUrl }
    });
    if (!updated) {
      throw new ResourceNotFoundError("User profile not found.");
    }
    await this.publish("customer.avatar-updated", userId, { avatarKey: input.avatarKey, avatarUrl });
    return serializeProfile(updated);
  }

  public async deleteAvatar(userId: string): Promise<CustomerProfile> {
    const updated = await this.customers.updateById(userId, {
      $unset: { avatarKey: "", avatarUrl: "" }
    });
    if (!updated) {
      throw new ResourceNotFoundError("User profile not found.");
    }
    await this.publish("customer.avatar-deleted", userId, {});
    return serializeProfile(updated);
  }

  private async requireAccount(userId: string): Promise<CustomerAccountDocument> {
    const account = await this.users.findById(userId);
    if (!account) {
      throw new ResourceNotFoundError("User profile not found.");
    }
    return account;
  }

  private async publish(
    type: string,
    aggregateId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.dependencies.events.publish({ type, aggregateId, payload });
  }
}
