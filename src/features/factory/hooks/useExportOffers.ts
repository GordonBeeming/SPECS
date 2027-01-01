import { useQuery } from "@tanstack/react-query";
import { plannerApi } from "@/features/planner/api";
import { useCurrentPlaythrough } from "@/features/playthrough/hooks/usePlaythroughs";
import { queryKeys } from "@/shared/query/keys";

export function useExportOffers(enabled = true) {
  const playthrough = useCurrentPlaythrough();
  return useQuery({
    queryKey: [...queryKeys.factory.exportOffers, playthrough.data?.id ?? null],
    queryFn: plannerApi.listExportOffers,
    enabled: enabled && !!playthrough.data,
  });
}
