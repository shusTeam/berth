package desktop

import (
	"context"
	"encoding/json"

	"berth/internal/extplugin"
	"berth/internal/safety"
)

func (s *Service) GetExtPlugins() extplugin.MarketOverview {
	return s.engine.ExtPlugins.Overview()
}

func (s *Service) RefreshExtPluginMarket(customURL string, useMirror *bool) (extplugin.MarketOverview, error) {
	ctx := context.Background()
	if useMirror != nil {
		if _, err := s.engine.ExtPlugins.SetUseMirror(ctx, *useMirror, safety.ConfirmToken{Confirmed: true}); err != nil {
			return s.engine.ExtPlugins.Overview(), err
		}
	}
	tok := safety.ConfirmToken{Confirmed: customURL != ""}
	return s.engine.ExtPlugins.RefreshMarket(ctx, customURL, tok)
}

func (s *Service) SetExtPlugin(idOrSource string, enabled *bool, customBin string, downloadPortable bool) (extplugin.MarketOverview, error) {
	return s.engine.ExtPlugins.InstallOrToggle(context.Background(), idOrSource, enabled, customBin, downloadPortable, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) RemoveExtPlugin(id string) (extplugin.MarketOverview, error) {
	return s.engine.ExtPlugins.Remove(context.Background(), id, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) InvokeExtPluginAction(pluginID, actionID string, params map[string]string) error {
	return s.engine.ExtPlugins.InvokeAction(context.Background(), pluginID, actionID, params)
}

func (s *Service) LoadExtPluginPage(pluginID, theme string) (extplugin.SandboxedPageBundle, error) {
	return s.engine.ExtPlugins.LoadSandboxedPage(pluginID, theme)
}

func (s *Service) InvokeExtPluginSidecar(pluginID, requestID, method string, params map[string]any) (extplugin.SidecarInvokeResult, error) {
	var rawParams []byte
	if params != nil {
		encoded, err := json.Marshal(params)
		if err != nil {
			return extplugin.SidecarInvokeResult{RequestID: requestID}, err
		}
		rawParams = encoded
	}
	return s.engine.ExtPlugins.InvokeSidecar(context.Background(), pluginID, requestID, method, rawParams)
}

func (s *Service) CancelExtPluginSidecar(pluginID, requestID string) error {
	return s.engine.ExtPlugins.CancelSidecar(pluginID, requestID)
}

func (s *Service) StopExtPluginSidecar(pluginID string) error {
	return s.engine.ExtPlugins.StopSidecar(pluginID)
}
