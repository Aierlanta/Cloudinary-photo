"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import ImageUpload from "@/components/admin/ImageUpload";
import { useToast } from "@/hooks/useToast";
import { ToastContainer } from "@/components/ui/Toast";
import { useAdminApi } from "@/lib/admin-api-client";
import styles from "../admin-pages.module.css";

interface Group {
  id: string;
  name: string;
  description?: string;
  createdAt: string;
  imageCount: number;
}

export default function ImagesPage() {
  const { adminFetch, selectedNodeId } = useAdminApi();
  const [groups, setGroups] = useState<Group[]>([]);
  const { toasts, removeToast } = useToast();
  const summaryAbortRef = useRef<AbortController | null>(null);
  const summaryDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadSummary = useCallback(async () => {
    summaryAbortRef.current?.abort();
    const controller = new AbortController();
    summaryAbortRef.current = controller;

    try {
      const response = await adminFetch("/api/admin/summary", {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.ok) {
        const data = await response.json();
        const groupsData = data.data?.groups || [];
        setGroups(Array.isArray(groupsData) ? groupsData : []);
      } else {
        console.error("加载后台概要失败:", response.statusText);
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      console.error("加载后台概要失败:", error);
    }
  }, [adminFetch]);

  useEffect(() => {
    void loadSummary();
    return () => {
      summaryAbortRef.current?.abort();
      if (summaryDebounceRef.current) {
        clearTimeout(summaryDebounceRef.current);
      }
    };
  }, [loadSummary, selectedNodeId]);

  const handleUploadSuccess = useCallback(() => {
    if (summaryDebounceRef.current) {
      clearTimeout(summaryDebounceRef.current);
    }
    summaryDebounceRef.current = setTimeout(() => {
      summaryDebounceRef.current = null;
      void loadSummary();
    }, 150);
  }, [loadSummary]);

  return (
    <div className={`${styles.page} admin-upload-page`}>
      <ImageUpload groups={groups} onUploadSuccess={handleUploadSuccess} />

      <ToastContainer toasts={toasts.map((toast) => ({ ...toast, onClose: removeToast }))} />
    </div>
  );
}
