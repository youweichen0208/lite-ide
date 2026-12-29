import { WidgetFrame } from "./WidgetFrame";
import type { WidgetsController } from "../widgets/use-widgets";

export function WidgetHost({ controller, active }: { controller: WidgetsController; active: boolean }) {
	if (!controller.source) return <div className="widget-loading" role="status">…</div>;
	return <WidgetFrame
		source={controller.source}
		frameId={controller.frameId}
		state={controller.state}
		presence={controller.presence}
		active={active}
		onStateChange={controller.changeState}
		onPresence={controller.setPresence}
		onSend={controller.sendToAgent}
		onRunResult={controller.runResult}
		onError={controller.reportError}
	/>;
}
